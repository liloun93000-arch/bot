import { describe, it, expect } from "vitest";
import { WhatsAppClient } from "@arbi/core";
import { silentLogger } from "./helpers";

describe("réponse depuis le numéro sur lequel le client a écrit", () => {
  it("envoie via le numéro du client s'il est connu, sinon via le numéro configuré", async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => { urls.push(url); return new Response(JSON.stringify({ messages: [{ id: "wamid.X" }] }), { status: 200 }); }) as unknown as typeof fetch;
    const wa = new WhatsAppClient({ apiBase: "https://g.test/v21", token: "t", phoneNumberId: "MAIN", minGapMs: 0, fetchFn, resolvePhoneNumberId: (w) => (w === "212" ? "OLD" : undefined) }, { canSendFreeForm: () => ({ ok: true }), canSendTemplate: () => ({ ok: true }), canSendManual: () => ({ ok: true }) } as never, silentLogger());
    await wa.sendText("212", "salut");
    await wa.sendText("336", "salut");
    expect(urls[0]).toContain("/OLD/messages");
    expect(urls[1]).toContain("/MAIN/messages");
  });
});
