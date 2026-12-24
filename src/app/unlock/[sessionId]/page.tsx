import { UnlockPaywallClient } from "@/components/blueprint/UnlockPaywallClient";
import { getBetaUnlockMode, getPaymentMode } from "@/lib/payments/provider";

export const dynamic = "force-dynamic";

export default function UnlockPaywallPage() {
  const betaUnlockMode = getBetaUnlockMode();
  const paymentMode = getPaymentMode();
  return (
    <UnlockPaywallClient
      betaUnlockMode={betaUnlockMode}
      paymentMode={paymentMode}
    />
  );
}
