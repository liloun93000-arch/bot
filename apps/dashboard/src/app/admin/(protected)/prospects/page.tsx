import Link from "next/link";
import { requireSession } from "@/lib/auth";
import { getRuntime } from "@/lib/core";
import { setProspectDecisionAction } from "./actions";

export const dynamic = "force-dynamic";

const GROUPES = [
  { key: "a_toi", titre: "🔥 À toi de jouer", aide: "Ton intervention peut faire basculer la vente." },
  { key: "attente", titre: "⏳ En attente", aide: "Intérêt réel ou relance demandée par le client." },
  { key: "valide", titre: "✅ Validé", aide: "Payé ou achat confirmé." },
  { key: "mort", titre: "❌ Mort", aide: "Refus, pas intéressé, hors sujet ou silence prolongé." },
] as const;

const BOUTONS: Array<{ key: string; label: string }> = [
  { key: "a_toi", label: "🔥" },
  { key: "attente", label: "⏳" },
  { key: "valide", label: "✅" },
  { key: "mort", label: "❌" },
];

const date = (ts: number): string => new Date(ts).toLocaleDateString("fr-FR", { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit" });

export default async function ProspectsPage({ searchParams }: { searchParams: Promise<{ vue?: string }> }) {
  await requireSession();
  const { vue = "a_toi" } = await searchParams;
  const { core } = getRuntime();
  const tous = core.prospects.list();
  const groupe = GROUPES.find((g) => g.key === vue) ?? GROUPES[0];
  const liste = tous
    .filter((p) => p.decision === groupe.key)
    .sort((a, b) => (a.relanceLe ?? Infinity) - (b.relanceLe ?? Infinity) || b.lastMsgTs - a.lastMsgTs);

  return (
    <div className="space-y-4">
      <div className="aj-lead-hero">
        <h1>🧭 Prospects</h1>
        <p>
          Chaque jour, le bot relit les conversations actives et prend <b>une décision</b> pour chaque client.
          Tu peux la corriger d'un clic : ta décision est gardée tant que le client n'a pas réécrit.
        </p>
      </div>

      <div className="aj-lead-pipe">
        {GROUPES.map((g) => (
          <Link key={g.key} href={`/admin/prospects?vue=${g.key}`} className={g.key === groupe.key ? "is-on" : ""}>
            <b>{tous.filter((p) => p.decision === g.key).length}</b>
            <span>{g.titre}</span>
          </Link>
        ))}
      </div>

      <p className="text-sm text-neutral-400">{groupe.aide}</p>

      {liste.length === 0 && (
        <div className="card text-center text-sm text-neutral-400">
          {tous.length === 0 ? "Le premier tri arrive dans quelques minutes." : "Aucun prospect dans cette colonne."}
        </div>
      )}

      <div className="aj-lead-list">
        {liste.map((p) => {
          const contact = core.contacts.get(p.waId);
          return (
            <article key={p.waId} className="card aj-lead">
              <div className="aj-lead-top">
                <div className="min-w-0">
                  <p className="aj-lead-name">{contact?.nom || `+${p.waId}`}</p>
                  <p className="aj-lead-offre">Dernier message le {date(p.lastMsgTs)}</p>
                </div>
              </div>
              <p className="aj-lead-besoin">{p.raison}</p>
              {p.relanceLe && (
                <p className="aj-lead-tags">
                  <span>🔔 Relance demandée le {date(p.relanceLe)}{p.relanceEnvoyee ? " · envoyée" : ""}</span>
                </p>
              )}
              <div className="aj-lead-actions">
                <Link href={`/admin/conversations/${p.waId}?from=${encodeURIComponent(`/admin/prospects?vue=${groupe.key}`)}`} className="btn btn-primary">
                  Ouvrir la conversation
                </Link>
                <div className="flex gap-1">
                  {BOUTONS.filter((b) => b.key !== p.decision).map((b) => (
                    <form key={b.key} action={setProspectDecisionAction.bind(null, p.waId, b.key)}>
                      <button type="submit" className="btn" title={GROUPES.find((g) => g.key === b.key)?.titre}>
                        {b.label}
                      </button>
                    </form>
                  ))}
                </div>
              </div>
              <p className="aj-lead-date">
                {p.origine === "humain" ? "✍️ Décision de Jacob" : "🤖 Décision du bot"} · {date(p.ts)}
              </p>
            </article>
          );
        })}
      </div>
    </div>
  );
}
