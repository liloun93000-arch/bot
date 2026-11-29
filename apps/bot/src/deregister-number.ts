import type { Logger } from "@arbi/core";

/**
 * Désactive (deregister) un numéro WhatsApp du compte, sur demande explicite du propriétaire.
 * Garde-fous : jamais le numéro configuré du bot ; l'identifiant doit exister dans le compte ET se terminer par les chiffres attendus.
 */
export async function deregisterNumber(
  env: { token: string; wabaId: string; mainPhoneNumberId: string; apiBase?: string },
  target: { id: string; tail: string },
  log: Pick<Logger, "info" | "warn">,
): Promise<void> {
  const base = env.apiBase ?? "https://graph.facebook.com/v21.0";
  const h = { Authorization: `Bearer ${env.token}` };
  if (!target.id || target.id === env.mainPhoneNumberId) { log.warn("deregister_refuse : identifiant vide ou numéro principal du bot"); return; }
  const list = await fetch(`${base}/${env.wabaId}/phone_numbers?fields=id,display_phone_number,status&limit=20`, { headers: h });
  const lj = (await list.json()) as { data?: Array<{ id: string; display_phone_number: string; status: string }> };
  const n = lj.data?.find((x) => x.id === target.id);
  if (!n) { log.warn(`deregister_refuse : identifiant ${target.id} absent du compte`); return; }
  if (!n.display_phone_number.replace(/\D/g, "").endsWith(target.tail)) { log.warn(`deregister_refuse : le numéro ${n.display_phone_number} ne se termine pas par ${target.tail}`); return; }
  log.info(`deregister_demande numero=${n.display_phone_number} etat_avant=${n.status}`);
  const res = await fetch(`${base}/${target.id}/deregister`, { method: "POST", headers: h });
  const body = (await res.json().catch(() => ({}))) as { success?: boolean; error?: { message?: string; code?: number; error_subcode?: number } };
  log.info(`deregister_resultat http=${res.status} success=${String(body.success)} erreur=${body.error ? `${body.error.code}/${body.error.error_subcode ?? "-"} ${String(body.error.message).slice(0, 200)}` : "aucune"}`);
  const after = await fetch(`${base}/${env.wabaId}/phone_numbers?fields=id,display_phone_number,status&limit=20`, { headers: h });
  const aj = (await after.json()) as { data?: Array<{ id: string; display_phone_number: string; status: string }> };
  log.info(`deregister_etat_apres ${(aj.data ?? []).map((x) => `${x.display_phone_number}=${x.status}${x.id === env.mainPhoneNumberId ? "(bot)" : ""}`).join(" ; ")}`);
}
