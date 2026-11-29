import { requireSession } from "@/lib/auth";
import { getRuntime } from "@/lib/core";

export const dynamic = "force-dynamic";

interface Row {
  id: number; kind: string; titre: string; cause: string; code: string; count: number; status: string;
  severity: string; first_seen: number; last_seen: number; resolved_at: number | null; notified: number; actions: string;
}

const quand = (ts: number): string =>
  new Date(ts).toLocaleString("fr-FR", { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const duree = (a: number, b: number): string => {
  const m = Math.max(1, Math.round((b - a) / 60_000));
  return m >= 120 ? `${Math.round(m / 60)} h` : `${m} min`;
};

export default async function IncidentsPage() {
  await requireSession();
  const { core } = getRuntime();
  let rows: Row[] = [];
  try {
    rows = core.sqlite.prepare(`SELECT * FROM incidents ORDER BY id DESC LIMIT 100`).all() as Row[];
  } catch {
    rows = []; // table créée au premier démarrage du bot avec la surveillance
  }
  const ouverts = rows.filter((r) => r.status === "ouvert");

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold text-neutral-900">Incidents techniques</h1>
        <p className="text-sm text-neutral-500">
          Pannes détectées par la surveillance de Jacob (Kimi, WhatsApp, traitement). Elles restent consultables après un redémarrage.
        </p>
      </div>
      <div className={`rounded-xl border p-3 text-sm ${ouverts.length ? "border-red-300 text-red-700" : "border-emerald-300 text-emerald-700"}`}>
        {ouverts.length ? `${ouverts.length} incident(s) en cours` : "Aucun incident en cours : Jacob fonctionne normalement."}
      </div>
      {rows.length === 0 ? (
        <p className="text-sm text-neutral-500">Aucun incident enregistré.</p>
      ) : (
        <ul className="space-y-2">
          {rows.map((r) => (
            <li key={r.id} className="rounded-xl border border-neutral-200 p-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-neutral-900">{r.titre.replace(/^JACOB — /, "")}</span>
                <span className={r.status === "ouvert" ? "text-red-600" : "text-emerald-600"}>
                  {r.status === "ouvert" ? "En cours" : "Résolu"}
                </span>
              </div>
              <div className="mt-1 text-neutral-600">{r.cause}</div>
              <div className="mt-1 text-xs text-neutral-500">
                Détecté {quand(r.first_seen)} · code {r.code} · {r.count} message(s)
                {r.resolved_at ? ` · résolu ${quand(r.resolved_at)} (durée ${duree(r.first_seen, r.resolved_at)})` : ""}
                {` · ${r.notified} alerte(s) Telegram`}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
