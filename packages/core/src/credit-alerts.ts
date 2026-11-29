import type { Core } from "./db";
import { kimiFlows, lastKimiSnap, type KimiSnap } from "./kimi-balance";

/**
 * Alertes préventives sur le solde Kimi : 10 USD (préventive) puis 5 USD (urgente).
 * Une seule alerte par seuil franchi ; remise à zéro quand le compte est rechargé.
 * Aucun appel au modèle : on ne lit que les relevés de solde déjà enregistrés.
 */
export const CREDIT_WARN = 10;
export const CREDIT_URGENT = 5;

export interface CreditStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

const usd = (n: number): string => `${n.toFixed(2)} USD`;

function stamp(ts: number): string {
  const d = new Date(ts).toISOString();
  return `${d.slice(0, 10)} ${d.slice(11, 16)} UTC`;
}

/** Autonomie estimée seulement si ≥ 6 h de relevés et une vraie consommation mesurée. */
export function creditStats(core: Core, snap: KimiSnap): { conso24: number | null; windowH: number; autonomieH: number | null } {
  lastKimiSnap(core); // garantit que la table existe
  const first = (core.sqlite.prepare(`SELECT MIN(ts) AS t FROM kimi_balance_snaps`).get() as { t: number | null } | undefined)?.t ?? null;
  if (first === null) return { conso24: null, windowH: 0, autonomieH: null };
  const from = Math.max(first, snap.ts - 24 * 3_600_000);
  const windowH = (snap.ts - from) / 3_600_000;
  if (windowH < 6) return { conso24: null, windowH, autonomieH: null };
  const { conso } = kimiFlows(core, from, snap.ts);
  if (conso <= 0) return { conso24: conso, windowH, autonomieH: null };
  return { conso24: conso, windowH, autonomieH: snap.available / (conso / windowH) };
}

function fmtDuration(h: number): string {
  if (h < 36) return `environ ${Math.max(1, Math.round(h))} h`;
  return `environ ${Math.round(h / 24)} jours`;
}

export function formatCreditAlert(level: 10 | 5, snap: KimiSnap, st: ReturnType<typeof creditStats>): string {
  const lines = [
    level === 5 ? "🔴 JACOB — CRÉDIT KIMI URGENT" : "🟠 JACOB — CRÉDIT KIMI BAS",
    "",
    "Projet : ARBI JACOB",
    `Niveau : ${level === 5 ? "URGENT (seuil 5 USD)" : "préventif (seuil 10 USD)"}`,
    `Solde disponible : ${usd(snap.available)}`,
    `Vérifié le : ${stamp(snap.ts)}`,
  ];
  if (st.conso24 !== null) lines.push(`Consommation récente : ${usd(st.conso24)} sur ${Math.round(st.windowH)} h`);
  if (st.autonomieH !== null) lines.push(`Autonomie estimée : ${fmtDuration(st.autonomieH)} au rythme actuel`);
  lines.push("", level === 5 ? "Conséquence : sans recharge, Jacob cessera bientôt de répondre aux clients. Rechargez le compte Kimi maintenant." : "Conséquence : aucune pour l'instant. Pensez à recharger le compte Kimi prochainement.");
  return lines.join("\n");
}

/** Évalue le solde ; renvoie le texte envoyé (ou null). `prev` = relevé précédent pour détecter une recharge. */
export async function evaluateCredit(
  core: Core,
  store: CreditStore,
  snap: KimiSnap,
  prev: KimiSnap | null,
  send: (text: string) => Promise<boolean>,
): Promise<string | null> {
  const level: 0 | 10 | 5 = snap.available <= CREDIT_URGENT ? 5 : snap.available <= CREDIT_WARN ? 10 : 0;
  const raw = store.get("credit_level") ?? "0";
  // Solde à zéro : l'alerte CRITIQUE (et le message de reprise) viennent de l'incident technique du moniteur ; ici on ne fait que mémoriser l'état.
  if (snap.available <= 0) {
    store.set("credit_level", "0z");
    return null;
  }
  const notified = (raw === "0z" ? 0 : Number(raw)) as 0 | 10 | 5;
  if (raw === "0z" && level === 0) {
    store.set("credit_level", "0");
    return null;
  }
  const recharged = !!prev && snap.available > prev.available + 0.5;

  if (level === 0) {
    if (notified !== 0) {
      store.set("credit_level", "0");
      const text = `✅ JACOB — CRÉDIT KIMI RÉTABLI\n\nSolde disponible : ${usd(snap.available)}\nVérifié le : ${stamp(snap.ts)}`;
      await send(text).catch(() => false);
      return text;
    }
    return null;
  }
  // Recharge qui laisse le solde sous un seuil : on repart de ce niveau sans ré-alerter.
  if (recharged && notified !== 0 && level > notified) {
    store.set("credit_level", String(level));
    return null;
  }
  // Alerte seulement quand on passe à un niveau PLUS urgent (jamais deux fois pour le même seuil).
  const urgency = (l: number): number => (l === 5 ? 2 : l === 10 ? 1 : 0);
  if (urgency(level) > urgency(notified)) {
    const text = formatCreditAlert(level, snap, creditStats(core, snap));
    const ok = await send(text).catch(() => false);
    if (ok) store.set("credit_level", String(level)); // sinon on retentera au prochain relevé
    return ok ? text : null;
  }
  if (urgency(level) < urgency(notified)) store.set("credit_level", String(level)); // remonté après recharge partielle
  return null;
}
