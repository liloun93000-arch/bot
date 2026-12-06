import type { Core, Logger } from "@arbi/core";

/**
 * Réglages décidés par Jacob (06/12/2026), appliqués UNE seule fois au démarrage. Ils restent ensuite
 * modifiables normalement dans Réglages du dashboard.
 *  - Relances : tous les clients intéressés, environ 3 h après le dernier message, puis une seconde
 *    environ 12 h plus tard, UNIQUEMENT dans la fenêtre gratuite de 24 h (jamais de template payant).
 *  - Alertes : envoyées sur le WhatsApp de Jacob pour qu'il intervienne directement.
 */
export function applyJacobSettings(core: Core, log: Logger): void {
  if (!core.sends.claim("seed:jacob-settings:2026-12-06")) return;
  core.settings.set("relance_auto_actif", true);
  core.settings.set("relance_auto_delai_h", 3);
  core.settings.set("relance_auto_max", 2);
  core.settings.set("relance_auto_delai2_h", 12);
  core.settings.set("relance_auto_template_hors_fenetre", false);
  const admins = (core.settings.get("admin_numbers") ?? []) as Array<{ number: string; actif: boolean }>;
  const jacob = "+33778783701";
  const digits = (n: string): string => n.replace(/[^\d]/g, "");
  const existing = admins.find((a) => digits(a.number) === digits(jacob));
  if (existing) existing.actif = true;
  else admins.push({ number: jacob, actif: true });
  core.settings.set("admin_numbers", admins);
  log.info({ admins: admins.length }, "jacob_settings_applied");
}
