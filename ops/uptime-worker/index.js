// Surveillance EXTERNE de Jacob : si le serveur est complètement arrêté, le moniteur interne ne peut plus parler.
// Ce Worker Cloudflare (cron toutes les 5 min) vérifie /health depuis l'extérieur et prévient Tonton sur Telegram.
// Aucune IA, aucun appel Kimi. Secrets à définir dans Cloudflare : TG_BOT_TOKEN, TG_CHAT_ID. Variable : HEALTH_URL.
export default {
  async scheduled(_event, env) {
    let ok = false;
    let detail = "";
    try {
      const r = await fetch(env.HEALTH_URL, { signal: AbortSignal.timeout(15000) });
      ok = r.ok;
      detail = `HTTP ${r.status}`;
    } catch (e) {
      detail = String(e && e.message ? e.message : e).slice(0, 120);
    }
    const prev = (await env.STATE.get("down")) === "1";
    const fails = Number((await env.STATE.get("fails")) || "0");
    if (!ok) {
      await env.STATE.put("fails", String(fails + 1));
      // Deux échecs d'affilée (≈ 5-10 min) avant d'alerter : évite les fausses alertes d'un redémarrage.
      if (fails + 1 >= 2 && !prev) {
        await env.STATE.put("down", "1");
        await env.STATE.put("since", String(Date.now()));
        await tg(env, `🔴 JACOB — SERVEUR INJOIGNABLE\n\nJacob ne peut plus répondre aux clients.\n\nCause : le serveur ne répond plus (${detail}).\n\nAction : vérifier le déploiement sur Railway.`);
      }
    } else {
      await env.STATE.put("fails", "0");
      if (prev) {
        const since = Number((await env.STATE.get("since")) || Date.now());
        const mins = Math.max(1, Math.round((Date.now() - since) / 60000));
        await env.STATE.put("down", "0");
        await tg(env, `🟢 JACOB — SERVEUR RÉTABLI\n\nLe serveur répond de nouveau.\nDurée de l'interruption : ${mins} min.`);
      }
    }
  },
};

async function tg(env, text) {
  await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: env.TG_CHAT_ID, text }),
  });
}
