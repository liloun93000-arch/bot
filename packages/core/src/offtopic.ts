/**
 * Demandes hors sujet : compteur PERSISTANT par client (survit aux redémarrages), seuil de trois.
 * Rien ici ne juge un message : c'est Kimi qui décide si une demande est hors sujet (outil `hors_sujet`) ;
 * ce module ne fait que compter, rappeler la règle et gérer le silence — jamais de liste de mots-clés.
 */
import type { Core } from "./db";

export const STRIKE_LIMIT = 3;
/** Les avertissements s'effacent après 7 jours sans nouvelle demande hors sujet. */
export const STRIKE_TTL_MS = 7 * 24 * 3600_000;

const ready = new WeakSet<object>();
function ensure(core: Core): void {
  if (ready.has(core)) return;
  core.sqlite
    .prepare(
      `CREATE TABLE IF NOT EXISTS offtopic (
        wa_id TEXT PRIMARY KEY,
        strikes INTEGER NOT NULL DEFAULT 0,
        muted INTEGER NOT NULL DEFAULT 0,
        total INTEGER NOT NULL DEFAULT 0,
        last_ts INTEGER NOT NULL DEFAULT 0,
        muted_at INTEGER
      )`,
    )
    .run();
  ready.add(core);
}

export interface OfftopicState { strikes: number; muted: boolean; total: number }

export function offtopicState(core: Core, waId: string): OfftopicState {
  ensure(core);
  const r = core.sqlite.prepare(`SELECT strikes, muted, total FROM offtopic WHERE wa_id = ?`).get(waId) as { strikes: number; muted: number; total: number } | undefined;
  return { strikes: r?.strikes ?? 0, muted: Boolean(r?.muted), total: r?.total ?? 0 };
}

export function isOfftopicMuted(core: Core, waId: string): boolean {
  return offtopicState(core, waId).muted;
}

/** Enregistre une demande hors sujet. Renvoie le numéro d'avertissement (1, 2, 3+) et si le silence est actif. */
export function recordOfftopic(core: Core, waId: string, now = Date.now()): { strikes: number; muted: boolean } {
  ensure(core);
  const cur = core.sqlite.prepare(`SELECT strikes, muted, last_ts FROM offtopic WHERE wa_id = ?`).get(waId) as { strikes: number; muted: number; last_ts: number } | undefined;
  const expired = cur && !cur.muted && now - cur.last_ts > STRIKE_TTL_MS;
  const strikes = (expired ? 0 : cur?.strikes ?? 0) + 1;
  const muted = strikes >= STRIKE_LIMIT ? 1 : 0;
  core.sqlite
    .prepare(
      `INSERT INTO offtopic (wa_id, strikes, muted, total, last_ts, muted_at) VALUES (?, ?, ?, 1, ?, ?)
       ON CONFLICT(wa_id) DO UPDATE SET strikes = ?, muted = ?, total = total + 1, last_ts = ?,
         muted_at = CASE WHEN ? = 1 AND muted_at IS NULL THEN ? ELSE muted_at END`,
    )
    .run(waId, strikes, muted, now, muted ? now : null, strikes, muted, now, muted, now);
  return { strikes, muted: Boolean(muted) };
}

/** Une vraie demande commerciale lève le silence et remet les avertissements à zéro (aucun blocage définitif). */
export function clearOfftopic(core: Core, waId: string): void {
  ensure(core);
  core.sqlite.prepare(`UPDATE offtopic SET strikes = 0, muted = 0, muted_at = NULL WHERE wa_id = ?`).run(waId);
}

/** Consigne renvoyée au modèle selon le numéro d'avertissement. */
export function offtopicInstruction(strikes: number): string {
  if (strikes <= 1) {
    return "HORS SUJET n°1 : réponds en une ou deux phrases courtes et polies que nous ne proposons pas ce type de prestation (ex. « Désolé, nous ne proposons pas ce type de prestation. » ou, pour une formation, « Il faudra te renseigner auprès d'un prestataire spécialisé. »), avec une formulation naturelle adaptée au contexte. AUCUN tutoriel, AUCUNE explication détaillée, AUCUNE recherche, n'invente aucune prestation, et ne relance pas la discussion sur ce sujet.";
  }
  if (strikes === 2) {
    return "HORS SUJET n°2 : rappelle brièvement et poliment que ce numéro est réservé aux prestations et aux services d'Arbi Jacob. Une ou deux phrases, aucune aide sur le sujet demandé, ne relance pas la discussion.";
  }
  return "HORS SUJET n°3 : ce client insiste sur des sujets étrangers à notre activité. Ta réponse doit être VIDE : n'envoie AUCUN message, aucun avertissement de plus. Tu reprendras normalement s'il revient avec une vraie demande sur nos prestations.";
}
