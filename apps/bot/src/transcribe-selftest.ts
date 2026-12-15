import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Contrôle de la transcription des vocaux : envoie 1 seconde de silence (≈ 0,0001 $) au service et journalise le
 * code de retour exact (clé refusée, crédit épuisé, modèle inconnu, format…). Une fois par démarrage.
 */
export async function transcribeSelftest(
  cfg: { apiUrl: string; apiKey: string; model: string },
  log: { info: (m: string) => void },
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: boolean; status?: number; detail?: string }> {
  if (!cfg.apiKey || !cfg.apiUrl) { log.info("transcription_selftest inactif (clé ou adresse absente)"); return { ok: false, detail: "inactif" }; }
  const dir = await mkdtemp(join(tmpdir(), "stt-"));
  try {
    const file = join(dir, "silence.ogg");
    const code = await new Promise<number>((resolve) => {
      const p = spawn("ffmpeg", ["-y", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "1", "-c:a", "libopus", file], { stdio: "ignore" });
      p.on("error", () => resolve(-1));
      p.on("close", (c) => resolve(c ?? -1));
    });
    if (code !== 0) { log.info(`transcription_selftest ffmpeg_indisponible code=${code}`); return { ok: false, detail: "ffmpeg" }; }
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(await readFile(file))], { type: "audio/ogg" }), "audio.ogg");
    form.append("model", cfg.model);
    form.append("language", "fr");
    const r = await fetchFn(cfg.apiUrl, { method: "POST", headers: { Authorization: `Bearer ${cfg.apiKey}` }, body: form });
    const body = (await r.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
    log.info(`transcription_selftest http=${r.status} modele=${cfg.model} ${r.ok ? "OK" : `ECHEC ${body}`}`);
    return r.ok ? { ok: true, status: r.status } : { ok: false, status: r.status, detail: body };
  } catch (e) {
    log.info(`transcription_selftest exception ${String(e).slice(0, 200)}`);
    return { ok: false, detail: String(e) };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
