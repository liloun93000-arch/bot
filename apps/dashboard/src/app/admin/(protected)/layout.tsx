import { logoutAction } from "@/lib/actions";
import { requireSession } from "@/lib/auth";
import { getRuntime } from "@/lib/core";
import { TabGuard } from "./tab-guard";
import { ActionToasts } from "./action-toasts";
import { jacobPending, jacobPendingCount } from "@/lib/jacob";
import { Icon } from "./icons";
import { NavShell, type BellAlert, type NavItem, type TabItem } from "./nav-shell";

export const dynamic = "force-dynamic";

export default async function ProtectedLayout({ children }: { children: React.ReactNode }) {
  const user = await requireSession();
  const { core } = getRuntime();
  // Pastille « Conversations » : UNIQUEMENT les clients repris en main par Jacob (bot pas rendu)
  // qui ont écrit en dernier et attendent une réponse. Les alertes ont déjà leur propre compteur.
  const aRepondre = core
    .conversationOverview()
    .filter((r) => r.modeHumain === 1 && r.dernierRole === "user" && !r.optOut).length;
  const nouveauxLeads = core.leads.countNouveaux();
  const enAttenteJacob = core.knowledge.escalations.countOpen();
  const botActif = Boolean(core.settings.get("bot_actif"));
  // Compteur unique « à traiter par Jacob » : questions inconnues + alertes ouvertes.
  const jacobCount = jacobPendingCount(core);
  const aToi = core.prospects.list().filter((p) => p.decision === "a_toi").length;
  const veulentPayer = core.payRequests.countNew();

  // Tout le back-office vit sous /admin ; la racine du domaine est le site public.
  const nav: NavItem[] = [
    { href: "/admin", label: "Vue d'ensemble", icon: "home" },
    { href: "/admin/conversations", label: "Conversations", icon: "chat", badge: aRepondre, tone: "red" },
    { href: "/admin/paiements", label: "💶 Veulent payer", icon: "target", badge: veulentPayer, tone: "red" },
    { href: "/admin/leads", label: "Clients prêts à acheter", icon: "target", badge: nouveauxLeads, tone: "amber" },
    { href: "/admin/prospects", label: "Prospects", icon: "target", badge: aToi, tone: "red" },
    { href: "/admin/analyse", label: "Analyse & Suggestions IA", icon: "chart" },
    { href: "/admin/relances", label: "Relances", icon: "chat" },
    { href: "/admin/questions", label: "Questions", icon: "help" },
    { href: "/admin/apprentissage", label: "Apprentissage", icon: "cap" },
    { href: "/admin/jacob", label: "Demandes de Jacob", icon: "headset", badge: jacobCount, tone: "red" },
    { href: "/admin/connaissances", label: "Base LLC / LTD", icon: "layers" },
    { href: "/admin/manager-ia", label: "Apprentissage IA", icon: "brain", badge: enAttenteJacob, tone: "amber" },
    { href: "/admin/sources", label: "Liens de suivi", icon: "chart" },
    { href: "/admin/conso", label: "Consommation Kimi", icon: "chart" },
    { href: "/admin/incidents", label: "Incidents techniques", icon: "help" },
    { href: "/admin/compta", label: "Compta", icon: "layers" },
    { href: "/admin/rendez-vous", label: "Rendez-vous", icon: "headset" },
    { href: "/admin/medias", label: "Photos clients", icon: "image" },
    { href: "/admin/catalogue", label: "Catalogue & tarifs", icon: "layers" },
    { href: "/admin/fichiers", label: "Fichiers du bot", icon: "clip" },
    { href: "/admin/reglages", label: "Réglages", icon: "gear" },
  ];

  const tabs: TabItem[] = [
    { href: "/admin", label: "Accueil", icon: "home" },
    { href: "/admin/conversations", label: "Conversations", icon: "chat", badge: aRepondre },
    { href: "/admin/jacob", label: "Jacob", icon: "headset", badge: jacobCount },
    { href: "/admin/medias", label: "Médias", icon: "image" },
    { href: "/admin/reglages", label: "Paramètres", icon: "gear" },
  ];

  // Cloche : les mêmes demandes que l'onglet Jacob (questions inconnues + alertes).
  const alerts: BellAlert[] = jacobPending(core)
    .slice(0, 5)
    .map((r) => ({
      id: r.key,
      waId: r.waId,
      nom: r.nom,
      categorie: r.kind === "question" ? "Question inconnue" : "Alerte",
      texte: r.question,
      href: "/admin/jacob",
    }));

  const logoutForm = (
    <form action={logoutAction}>
      <button type="submit" className="flex items-center gap-2 hover:text-white">
        <Icon name="logout" size={18} /> Déconnexion
      </button>
    </form>
  );

  return (
    <div className="aj-shell">
      <TabGuard />
      <ActionToasts />
      <NavShell
        nav={nav}
        tabs={tabs}
        alerts={alerts}
        alertCount={jacobCount}
        userName={user}
        botActif={botActif}
        logoutForm={logoutForm}
      >
        {children}
      </NavShell>
    </div>
  );
}
