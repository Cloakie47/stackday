import { NOT_DEPLOYED } from "@/lib/contracts";
import { NETWORK } from "@/lib/network";

/** Shown instead of a page that needs a lending market when this network has none (the mainnet placeholder). */
export function NotDeployed() {
  return (
    <div className="mx-auto max-w-[720px] px-4 py-10 sm:px-7">
      <div className="rounded-2xl border border-line bg-surface px-5 py-4 text-[14px] text-ink-soft" role="status">
        {NOT_DEPLOYED ?? `There is no lending market on ${NETWORK.name} yet.`}
      </div>
    </div>
  );
}
