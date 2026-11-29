/**
 * Responsable informatique de Jacob : détection des pannes RÉELLES, incidents persistants, alertes Telegram.
 *
 * Indépendance totale vis-à-vis de Kimi : aucun appel IA ici. Les messages sont des gabarits dynamiques alimentés
 * par les vrais codes d'erreur ; une cause inconnue est dite « en cours d'identification », jamais inventée.
 * Aucun jeton, clé ou donnée client n'apparaît dans les alertes (nettoyage systématique).
 */
import type { Core } from "./db";

export type Severity = "critique" | "alerte" | "info";

export interface IncidentRow {
  id: number;
  kind: string;
  titre: string;
  cause: string;
  code: string;
  count: number;
  status: "ouvert" | "resolu";
  severity: Severity;
  first_seen: number;
  last_seen: number;
  resolved_at: number | null;
  notified: number;
  last_notified_at: number | null;
  last_notified_count: number;
  actions: string;
}

export interface Classified {
  kind: string;
  code: string;
  cause: string;
  severity: Severity;
  icon: string;
  titre: string;
  consequence: string;
  action: string;
}

export interface Notifier {
  send(text: string): Promise<boolean>;
}

/** Retire jetons, clés, numéros de téléphone et URLs avec secret avant tout affichage. */
export function sanitize(text: string, max = 220): string {
  return String(text ?? "")
    .replace(/(sk-[A-Za-z0-9_-]{8,}|EAA[A-Za-z0-9]{12,}|Bearer\s+[A-Za-z0-9._-]{8,}|[A-Fa-f0-9]{32,})/g, "[masqué]")
    .replace(/\+?\d[\d ]{9,}\d/g, "[numéro]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

const CREDITS_RE = /insufficient|balance|quota|recharge|top.?up|billing|suspend|arrear|exceeded_current|payment required/i;
const AUTH_RE = /invalid.*(api.?key|auth)|api.?key.*(invalid|expired|incorrect)|authentication|unauthor|expired/i;

interface ErrLike { status?: number; code?: string; name?: string; message?: string; error?: unknown }

/** Classe une erreur d'appel à Kimi (SDK Anthropic compatible). */
export function classifyLlmError(err: unknown): Classified {
  const e = (err ?? {}) as ErrLike;
  const status = typeof e.status === "number" ? e.status : undefined;
  const raw = sanitize(`${e.message ?? ""} ${typeof e.error === "object" ? JSON.stringify(e.error) : String(e.error ?? "")}`, 300);
  const code = status ? `HTTP ${status}` : (e.code ?? e.name ?? "erreur");
  const base = { code, icon: "🔴", titre: "JACOB — INCIDENT KIMI", consequence: "Jacob ne peut plus répondre aux clients." };
  if (status === 402 || (status !== undefined && status !== 401 && CREDITS_RE.test(raw))) {
    return { ...base, kind: "kimi_credits", cause: "crédits Kimi insuffisants ou épuisés.", severity: "critique", action: "recharger le compte Kimi." };
  }
  if (status === 401 || status === 403 || AUTH_RE.test(raw)) {
    return { ...base, kind: "kimi_auth", cause: "clé API Kimi refusée (invalide ou expirée).", severity: "critique", action: "vérifier ou remplacer la clé ANTHROPIC_API_KEY." };
  }
  if (status === 429) {
    return { icon: "⚠️", titre: "JACOB — LIMITE KIMI", kind: "kimi_rate", code, cause: "Kimi limite temporairement le nombre de requêtes.", severity: "alerte", consequence: "Certaines réponses sont retardées ou échouent.", action: "aucune si ça passe vite ; sinon vérifier le palier de l'API Kimi." };
  }
  if (/timeout|timed out|ETIMEDOUT|aborted due to timeout/i.test(`${e.name} ${e.message}`) || e.name === "APIConnectionTimeoutError") {
    return { icon: "⚠️", titre: "JACOB — KIMI TROP LENT", kind: "kimi_timeout", code, cause: "Kimi ne répond pas dans le délai.", severity: "alerte", consequence: "Des réponses aux clients échouent ou arrivent en retard.", action: "attendre ; si ça dure, vérifier l'état de Kimi." };
  }
  if ((status !== undefined && status >= 500) || /overload|unavailable|ECONNRESET|ENOTFOUND|ECONNREFUSED|fetch failed|connection/i.test(`${e.name} ${e.message}`)) {
    return { icon: "🔴", titre: "JACOB — KIMI INDISPONIBLE", kind: "kimi_down", code, cause: "Kimi est indisponible ou injoignable.", severity: "critique", consequence: "Jacob ne peut plus répondre aux clients.", action: "attendre le retour de Kimi ; vérifier leur page d'état." };
  }
  return { icon: "⚠️", titre: "JACOB — ERREUR DE TRAITEMENT", kind: "traitement", code, cause: raw ? `erreur : ${raw.slice(0, 160)}` : "en cours d'identification.", severity: "alerte", consequence: "Certains messages clients ne reçoivent pas de réponse.", action: "à examiner dans les journaux du serveur." };
}

/** Classe un refus d'envoi côté WhatsApp (Meta). */
export function classifyMetaError(code: string | number | undefined, message?: string): Classified {
  const c = String(code ?? "?");
  const msg = sanitize(message ?? "", 160);
  if (c === "131042") {
    return { kind: "meta_paiement", code: c, icon: "🔴", titre: "JACOB — ERREUR WHATSAPP (PAIEMENT)", cause: "Meta refuse la livraison : problème de moyen de paiement du compte WhatsApp Business.", severity: "critique", consequence: "Aucun message de Jacob n'est livré aux clients.", action: "vérifier le moyen de paiement dans le compte WhatsApp Business (Meta)." };
  }
  if (c === "131047") {
    return { kind: "meta_fenetre", code: c, icon: "ℹ️", titre: "JACOB — MESSAGES HORS DÉLAI 24 H", cause: "le client n'a pas écrit depuis plus de 24 h : seul un modèle approuvé peut être envoyé.", severity: "info", consequence: "Des réponses tardives ne sont pas livrées.", action: "utiliser la relance par modèle." };
  }
  if (c === "131049") {
    return { kind: "meta_qualite", code: c, icon: "ℹ️", titre: "JACOB — MESSAGE LIMITÉ PAR META", cause: "Meta limite les messages marketing vers certains numéros.", severity: "info", consequence: "Quelques messages de relance ne sont pas livrés.", action: "aucune." };
  }
  if (["190", "463", "368", "131031", "131056"].includes(c) || /access token|account.*(restrict|locked|disabled)/i.test(msg)) {
    return { kind: "meta_compte", code: c, icon: "🔴", titre: "JACOB — ERREUR WHATSAPP (COMPTE)", cause: `Meta signale un problème de compte ou d'accès (${msg || "voir code"}).`, severity: "critique", consequence: "Les messages de Jacob peuvent ne plus partir.", action: "vérifier le compte WhatsApp Business et le jeton d'accès." };
  }
  return { kind: "meta_autre", code: c, icon: "⚠️", titre: "JACOB — ERREUR WHATSAPP", cause: msg ? `Meta a refusé l'envoi : ${msg}` : "Meta a refusé l'envoi (motif non communiqué).", severity: "alerte", consequence: "Certains messages ne sont pas livrés.", action: "vérifier le problème indiqué." };
}

export function generic(kind: string, code: string, cause: string, severity: Severity = "alerte"): Classified {
  const titles: Record<string, string> = {
    base_de_donnees: "JACOB — ERREUR BASE DE DONNÉES",
    processus: "JACOB — ERREUR INTERNE",
    media: "JACOB — ERREUR PHOTOS / VOCAUX",
    webhook: "JACOB — PROBLÈME DE RÉCEPTION",
    tache: "JACOB — TÂCHE AUTOMATIQUE BLOQUÉE",
    bloques: "JACOB — MESSAGES BLOQUÉS",
    solde_kimi: "JACOB — SOLDE KIMI BAS",
  };
  return { kind, code, icon: severity === "critique" ? "🔴" : "⚠️", titre: titles[kind] ?? "JACOB — INCIDENT", cause, severity, consequence: "Jacob peut ne pas répondre correctement aux clients.", action: "à examiner dans les journaux du serveur." };
}

const REMINDER_MS = 3 * 3600_000;
const UPDATE_MIN_GAP_MS = 10 * 60_000;
const AUTO_RESOLVE_MS = 2 * 3600_000;
const THRESHOLDS = [5, 20, 50, 100, 250, 500, 1000];

export function formatAlert(c: Classified, count: number, opts: { update?: boolean; reminder?: boolean } = {}): string {
  const head = `${c.icon} ${c.titre}${opts.update ? " (mise à jour)" : opts.reminder ? " (toujours en cours)" : ""}`;
  const lines = [head, "", c.consequence, "", `Cause : ${c.cause}`];
  if (count > 1) lines.push(`Messages concernés : ${count}`);
  lines.push(`Code : ${c.code}`, "", `Action : ${c.action}`);
  return lines.join("\n");
}

export function createMonitor(core: Core, notifier: Notifier | null, log: { info: (m: string) => void; warn: (m: string) => void }, now: () => number = Date.now) {
  core.sqlite
    .prepare(
      `CREATE TABLE IF NOT EXISTS incidents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL, titre TEXT NOT NULL, cause TEXT NOT NULL DEFAULT '', code TEXT NOT NULL DEFAULT '',
        count INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'ouvert', severity TEXT NOT NULL DEFAULT 'alerte',
        first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, resolved_at INTEGER,
        notified INTEGER NOT NULL DEFAULT 0, last_notified_at INTEGER, last_notified_count INTEGER NOT NULL DEFAULT 0,
        actions TEXT NOT NULL DEFAULT ''
      )`,
    )
    .run();
  core.sqlite.prepare(`CREATE INDEX IF NOT EXISTS idx_incidents_kind ON incidents (kind, status)`).run();
  core.sqlite.prepare(`CREATE TABLE IF NOT EXISTS monitor_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`).run();

  const getState = (k: string): string | null => (core.sqlite.prepare(`SELECT value FROM monitor_state WHERE key = ?`).get(k) as { value: string } | undefined)?.value ?? null;
  const setState = (k: string, v: string): void => void core.sqlite.prepare(`INSERT OR REPLACE INTO monitor_state (key, value) VALUES (?, ?)`).run(k, v);

  const open = (kind: string): IncidentRow | undefined =>
    core.sqlite.prepare(`SELECT * FROM incidents WHERE kind = ? AND status = 'ouvert' ORDER BY id DESC LIMIT 1`).get(kind) as IncidentRow | undefined;

  let warnedNoNotifier = false;
  async function push(text: string): Promise<boolean> {
    if (!notifier) {
      if (!warnedNoNotifier) { log.warn("monitor_telegram_non_configure : incidents enregistrés, aucune alerte envoyée"); warnedNoNotifier = true; }
      return false;
    }
    try { return await notifier.send(text); } catch { return false; }
  }

  const monitor = {
    getState, setState,

    /** Enregistre une défaillance ; envoie la première alerte tout de suite, puis regroupe. */
    async fail(c: Classified, messages = 1): Promise<void> {
      const t = now();
      let inc = open(c.kind);
      if (!inc) {
        const res = core.sqlite
          .prepare(`INSERT INTO incidents (kind, titre, cause, code, count, severity, first_seen, last_seen) VALUES (?,?,?,?,?,?,?,?)`)
          .run(c.kind, c.titre, c.cause, c.code, messages, c.severity, t, t);
        inc = core.sqlite.prepare(`SELECT * FROM incidents WHERE id = ?`).get(Number((res as { lastInsertRowid: number | bigint }).lastInsertRowid)) as IncidentRow;
      } else {
        core.sqlite.prepare(`UPDATE incidents SET count = count + ?, last_seen = ?, cause = ?, code = ? WHERE id = ?`).run(messages, t, c.cause, c.code, inc.id);
        inc = { ...inc, count: inc.count + messages, last_seen: t };
      }
      // info = historique seulement, sauf si ça devient massif.
      const wantsAlert = c.severity !== "info" || inc.count >= 10;
      if (!wantsAlert) return;
      const first = inc.notified === 0;
      const crossed = THRESHOLDS.find((n) => inc!.count >= n && inc!.last_notified_count < n);
      const gapOk = !inc.last_notified_at || t - inc.last_notified_at >= UPDATE_MIN_GAP_MS;
      if (first || (crossed !== undefined && gapOk)) {
        const ok = await push(formatAlert(c, inc.count, { update: !first }));
        if (ok) {
          core.sqlite.prepare(`UPDATE incidents SET notified = notified + 1, last_notified_at = ?, last_notified_count = ?, actions = actions || ? WHERE id = ?`)
            .run(t, inc.count, `${new Date(t).toISOString()} alerte envoyée\n`, inc.id);
        }
      }
    },

    /** Résout les incidents d'une famille (préfixe) et prévient, avec le nombre réel de messages en attente. */
    async resolve(prefix: string, backlog: () => number, why: string): Promise<void> {
      const rows = core.sqlite.prepare(`SELECT * FROM incidents WHERE status = 'ouvert' AND kind LIKE ?`).all(`${prefix}%`) as IncidentRow[];
      for (const inc of rows) {
        const t = now();
        core.sqlite.prepare(`UPDATE incidents SET status = 'resolu', resolved_at = ?, actions = actions || ? WHERE id = ?`).run(t, `${new Date(t).toISOString()} rétabli : ${why}\n`, inc.id);
        if (inc.notified > 0) {
          const mins = Math.max(1, Math.round((t - inc.first_seen) / 60_000));
          await push(`🟢 JACOB — SERVICE RÉTABLI\n\nLe problème « ${inc.titre.replace(/^JACOB — /, "").toLowerCase()} » est résolu (${why}).\nJacob peut de nouveau traiter les messages clients.\n\nDurée de l'interruption : ${mins >= 120 ? `${Math.round(mins / 60)} h` : `${mins} min`}.\nMessages en attente : ${backlog()}.`);
        }
      }
    },

    /** Contrôle périodique : rappels des incidents critiques ouverts, résolution automatique des incidents anciens. */
    async housekeeping(): Promise<void> {
      const t = now();
      const rows = core.sqlite.prepare(`SELECT * FROM incidents WHERE status = 'ouvert'`).all() as IncidentRow[];
      for (const inc of rows) {
        if (inc.severity === "critique" && inc.notified > 0 && inc.last_notified_at !== null && t - inc.last_notified_at >= REMINDER_MS) {
          const c: Classified = { kind: inc.kind, code: inc.code, cause: inc.cause, severity: "critique", icon: "🔴", titre: inc.titre, consequence: "Le problème n'est toujours pas résolu.", action: "voir l'alerte initiale." };
          if (await push(formatAlert(c, inc.count, { reminder: true }))) {
            core.sqlite.prepare(`UPDATE incidents SET last_notified_at = ? WHERE id = ?`).run(t, inc.id);
          }
        }
        if (t - inc.last_seen >= AUTO_RESOLVE_MS && !inc.kind.startsWith("bloques") && inc.kind !== "solde_kimi") {
          core.sqlite.prepare(`UPDATE incidents SET status = 'resolu', resolved_at = ?, actions = actions || ? WHERE id = ?`).run(t, `${new Date(t).toISOString()} clos automatiquement : plus d'erreur depuis 2 h\n`, inc.id);
        }
      }
    },

    /** Messages clients restés sans réponse (fenêtre ouverte, hors silences volontaires). */
    unanswered(): number {
      const t = now();
      const rows = core.sqlite
        .prepare(
          `SELECT m.wa_id AS waId FROM messages m
            WHERE m.id = (SELECT MAX(id) FROM messages WHERE wa_id = m.wa_id) AND m.role = 'user'
              AND m.ts >= ? AND m.ts <= ?`,
        )
        .all(t - 24 * 3600_000, t - 15 * 60_000) as Array<{ waId: string }>;
      let n = 0;
      for (const r of rows) {
        const c = core.contacts.get(r.waId);
        if (!c || c.optOut || c.modeHumain) continue;
        if (core.alerts.hasOpenFor(r.waId)) continue;
        if (monitor.isMuted(r.waId)) continue;
        n++;
      }
      return n;
    },

    /** Silence volontaire (hors-sujet répété) : jamais considéré comme une panne. */
    isMuted(waId: string): boolean {
      try {
        const r = core.sqlite.prepare(`SELECT muted FROM offtopic WHERE wa_id = ?`).get(waId) as { muted: number } | undefined;
        return Boolean(r?.muted);
      } catch {
        return false;
      }
    },

    list(limit = 100): IncidentRow[] {
      return core.sqlite.prepare(`SELECT * FROM incidents ORDER BY id DESC LIMIT ?`).all(limit) as IncidentRow[];
    },
  };
  return monitor;
}

export type Monitor = ReturnType<typeof createMonitor>;
