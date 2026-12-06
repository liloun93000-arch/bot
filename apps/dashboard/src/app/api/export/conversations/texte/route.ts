import { getSessionUser } from "@/lib/auth";
import { getRuntime } from "@/lib/core";

export const dynamic = "force-dynamic";

const LABEL: Record<string, string> = { user: "Client", assistant: "Bot", human: "Jacob" };
const paris = (ts: number): string =>
  new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", dateStyle: "short", timeStyle: "short" }).format(new Date(ts));

/** Texte brut de UNE conversation (téléchargement immédiat, sans médias). Réservé à l'admin connecté. */
export async function GET(req: Request): Promise<Response> {
  const user = await getSessionUser();
  if (!user) return new Response("Non autorisé", { status: 401 });
  const waId = new URL(req.url).searchParams.get("id") ?? "";
  if (!/^\d{5,20}$/.test(waId)) return new Response("Identifiant invalide.", { status: 400 });
  const { core } = getRuntime();
  const contact = core.contacts.get(waId);
  if (!contact) return new Response("Conversation introuvable.", { status: 404 });
  const rows = core.messages.fullTranscript(waId);
  const out = [`CONVERSATION ${contact.nom || "(sans nom)"} — +${waId}`, `Messages : ${rows.length}`, "", "—".repeat(40), ""];
  for (const m of rows) out.push(`[${paris(m.ts)}] ${LABEL[m.role] ?? m.role} :`, m.contenu, "");
  const nom = (contact.nom || "client").normalize("NFD").replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "client";
  return new Response(out.join("\n"), {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Disposition": `attachment; filename="conversation-${waId}-${nom}.txt"`,
      "Cache-Control": "private, no-store",
    },
  });
}
