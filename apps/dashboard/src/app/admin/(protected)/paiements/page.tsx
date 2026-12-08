import Link from "next/link";
import { requireSession } from "@/lib/auth";
import { getRuntime } from "@/lib/core";
import { setPayRequestStatutAction } from "./actions";

export const dynamic = "force-dynamic";

const quand = (ts: number): string =>
  new Date(ts).toLocaleString("fr-FR", { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

export default async function PaiementsPage({ searchParams }: { searchParams: Promise<{ vue?: string }> }) {
  await requireSession();
  const { vue = "nouveau" } = await searchParams;
  const statut = vue === "traite" ? "traite" : "nouveau";
  const { core } = getRuntime();
  const nouveaux = core.payRequests.list("nouveau");
  const traites = core.payRequests.list("traite");
  const liste = statut === "nouveau" ? nouveaux : traites;

  return (
    <div className="space-y-4">
      <div className="aj-lead-hero">
        <h1>💶 Veulent payer</h1>
        <p>
          Les clients qui ont <b>clairement</b> dit qu'ils veulent payer, ou qui demandent un <b>appel</b>. Le bot leur a donné
          l'étape de paiement ou ton numéro, et tu reçois une notification WhatsApp à chaque nouvelle fiche.
        </p>
      </div>

      <div className="aj-lead-pipe">
        <Link href="/admin/paiements?vue=nouveau" className={statut === "nouveau" ? "is-on" : ""}>
          <b>{nouveaux.length}</b>
          <span>🔥 À traiter</span>
        </Link>
        <Link href="/admin/paiements?vue=traite" className={statut === "traite" ? "is-on" : ""}>
          <b>{traites.length}</b>
          <span>✅ Traités</span>
        </Link>
      </div>

      {liste.length === 0 && (
        <div className="card text-center text-sm text-neutral-400">
          {statut === "nouveau" ? "Aucun client en attente de paiement ou d'appel pour l'instant." : "Aucune fiche traitée."}
        </div>
      )}

      <div className="aj-lead-list">
        {liste.map((r) => {
          const contact = core.contacts.get(r.waId);
          return (
            <article key={r.id} className="card aj-lead">
              <div className="aj-lead-top">
                <div className="min-w-0">
                  <p className="aj-lead-name">{contact?.nom || `+${r.waId}`}</p>
                  <p className="aj-lead-offre">{r.type === "appel" ? "📞 Veut un appel" : "💶 Veut payer"}{r.offre ? ` · ${r.offre}` : ""}</p>
                </div>
              </div>
              {r.detail && <p className="aj-lead-besoin">{r.detail}</p>}
              <p className="aj-lead-tags">
                <span>📱 +{r.waId}</span>
              </p>
              <div className="aj-lead-actions">
                <Link href={`/admin/conversations/${r.waId}?from=${encodeURIComponent(`/admin/paiements?vue=${statut}`)}`} className="btn btn-primary">
                  Ouvrir la conversation
                </Link>
                <form action={setPayRequestStatutAction.bind(null, r.id, statut === "nouveau" ? "traite" : "nouveau")}>
                  <button type="submit" className="btn">
                    {statut === "nouveau" ? "✅ Traité" : "↩️ Remettre à traiter"}
                  </button>
                </form>
              </div>
              <p className="aj-lead-date">Le {quand(r.ts)}</p>
            </article>
          );
        })}
      </div>
    </div>
  );
}
