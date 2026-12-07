"use server";

import { revalidatePath } from "next/cache";
import { PROSPECT_DECISIONS, type ProspectDecision } from "@arbi/core";
import { requireSession } from "@/lib/auth";
import { getRuntime } from "@/lib/core";

/** Correction de Jacob : gardée tant que le client n'a pas réécrit (le tri quotidien la respecte). */
export async function setProspectDecisionAction(waId: string, decision: string): Promise<void> {
  await requireSession();
  if (!(PROSPECT_DECISIONS as readonly string[]).includes(decision)) return;
  const { core } = getRuntime();
  const prev = core.prospects.get(waId);
  const last = (core.sqlite.prepare(`SELECT MAX(ts) AS t FROM messages WHERE wa_id = ?`).get(waId) as { t: number | null }).t ?? 0;
  core.prospects.upsert({
    waId,
    decision: decision as ProspectDecision,
    raison: prev?.raison || "Décision de Jacob",
    relanceLe: decision === "attente" ? (prev?.relanceLe ?? null) : null,
    origine: "humain",
    lastMsgTs: last,
  });
  revalidatePath("/admin/prospects");
}
