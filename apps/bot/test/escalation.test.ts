import { describe, it, expect } from "vitest";

import { isPaymentReply, stripJacobNumbers } from "../src/escalation";
describe("numéro de paiement de Jacob", () => {
  it("autorisé quand la réponse mène au paiement, retiré sinon", () => {
    const num = ["+33 7 78 78 37 01"];
    const pay = "Parfait ! Pour régler, écris à Jacob au +33 7 78 78 37 01, il s'occupe de ton paiement.";
    const info = "Pour toute question tu peux écrire à Jacob au +33 7 78 78 37 01.";
    expect(isPaymentReply(pay)).toBe(true);
    expect(isPaymentReply(info)).toBe(false);
    expect(stripJacobNumbers(info, num).stripped).toBe(true);
  });
});
