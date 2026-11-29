# Surveillance externe (Cloudflare Worker) — déploiement

Depuis ce dossier :
1. npx wrangler login
2. npx wrangler kv namespace create STATE  (copier l'id dans wrangler.toml)
3. npx wrangler secret put TG_BOT_TOKEN
4. npx wrangler secret put TG_CHAT_ID
5. npx wrangler deploy

HEALTH_URL est déjà renseignée. Contrôle toutes les 5 min, alerte Tonton après 2 échecs.
