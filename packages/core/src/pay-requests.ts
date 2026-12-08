/**
 * « Veulent payer » (décision de Jacob, 8 décembre 2026) : une case du tableau de bord pour les clients qui
 * ont CLAIREMENT dit vouloir payer, ou qui demandent un appel avec Jacob. Chaque nouvelle fiche notifie
 * Jacob sur WhatsApp. Le bot continue de répondre normalement (ce n'est pas une alerte).
 */

export const PAY_REQUEST_TYPES = ["paiement", "appel"] as const;
export type PayRequestType = (typeof PAY_REQUEST_TYPES)[number];

export interface PayRequestRow {
  id: number;
  waId: string;
  type: PayRequestType;
  offre: string;
  detail: string;
  statut: "nouveau" | "traite";
  ts: number;
}

interface RawRow {
  id: number;
  wa_id: string;
  type: string;
  offre: string;
  detail: string;
  statut: string;
  ts: number;
}

type RawDb = {
  exec(sql: string): unknown;
  prepare(sql: string): { run(...a: unknown[]): unknown; get(...a: unknown[]): unknown; all(...a: unknown[]): unknown[] };
};

const toRow = (r: RawRow): PayRequestRow => ({
  id: r.id,
  waId: r.wa_id,
  type: r.type === "appel" ? "appel" : "paiement",
  offre: r.offre,
  detail: r.detail,
  statut: r.statut === "traite" ? "traite" : "nouveau",
  ts: r.ts,
});

/** Une même demande (client + type) encore ouverte n'est pas recréée pendant 3 jours. */
const DEDUPE_MS = 3 * 24 * 3600 * 1000;

export function createPayRequests(sqlite: RawDb, now: () => number = Date.now) {
  sqlite.exec(`
CREATE TABLE IF NOT EXISTS pay_requests (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  wa_id   TEXT NOT NULL,
  type    TEXT NOT NULL,
  offre   TEXT NOT NULL DEFAULT '',
  detail  TEXT NOT NULL DEFAULT '',
  statut  TEXT NOT NULL DEFAULT 'nouveau',
  ts      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pay_requests ON pay_requests (statut, ts);`);

  return {
    /** Crée la fiche ; `deduped` = une fiche du même type est déjà ouverte pour ce client. */
    add(p: { waId: string; type: PayRequestType; offre?: string; detail?: string }): { id: number; deduped: boolean } {
      const open = sqlite
        .prepare(`SELECT * FROM pay_requests WHERE wa_id = ? AND type = ? AND statut = 'nouveau' AND ts >= ? ORDER BY id DESC LIMIT 1`)
        .get(p.waId, p.type, now() - DEDUPE_MS) as RawRow | undefined;
      if (open) {
        // Complète la fiche existante si le bot apporte une précision (offre, créneau).
        if ((p.offre && !open.offre) || (p.detail && p.detail !== open.detail)) {
          sqlite
            .prepare(`UPDATE pay_requests SET offre = ?, detail = ? WHERE id = ?`)
            .run((p.offre || open.offre).slice(0, 200), (p.detail || open.detail).slice(0, 400), open.id);
        }
        return { id: open.id, deduped: true };
      }
      const r = sqlite
        .prepare(`INSERT INTO pay_requests (wa_id, type, offre, detail, statut, ts) VALUES (?, ?, ?, ?, 'nouveau', ?)`)
        .run(p.waId, p.type, (p.offre ?? "").slice(0, 200), (p.detail ?? "").slice(0, 400), now()) as { lastInsertRowid?: number | bigint };
      return { id: Number(r.lastInsertRowid ?? 0), deduped: false };
    },
    list(statut?: "nouveau" | "traite"): PayRequestRow[] {
      const rows = statut
        ? (sqlite.prepare(`SELECT * FROM pay_requests WHERE statut = ? ORDER BY ts DESC LIMIT 300`).all(statut) as RawRow[])
        : (sqlite.prepare(`SELECT * FROM pay_requests ORDER BY ts DESC LIMIT 300`).all() as RawRow[]);
      return rows.map(toRow);
    },
    countNew(): number {
      return (sqlite.prepare(`SELECT COUNT(*) AS n FROM pay_requests WHERE statut = 'nouveau'`).get() as { n: number }).n;
    },
    setStatut(id: number, statut: "nouveau" | "traite"): void {
      sqlite.prepare(`UPDATE pay_requests SET statut = ? WHERE id = ?`).run(statut, id);
    },
  };
}
