"use server";

import { revalidatePath } from "next/cache";
import { requireSession } from "@/lib/auth";
import { getRuntime } from "@/lib/core";

export async function setPayRequestStatutAction(id: number, statut: "nouveau" | "traite"): Promise<void> {
  await requireSession();
  if (statut !== "nouveau" && statut !== "traite") return;
  getRuntime().core.payRequests.setStatut(id, statut);
  revalidatePath("/admin/paiements");
}
