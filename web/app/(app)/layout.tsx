import { ChatDock } from "@/components/chat/chat-dock";
import { Shell } from "@/components/shell";
import { FEATURES, NETWORK } from "@/lib/network";

export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      {NETWORK.pilot?.paused && (
        <div role="status" className="bg-warn-soft px-4 py-2 text-center text-[13px] font-medium text-warn">
          New deposits, borrows and buys are paused on this pilot. Claim, repay and withdraw still work.
        </div>
      )}
      <Shell>{children}</Shell>
      {/* The chat assistant is off on Base mainnet (issue #108, decision 3); /api/chat refuses there too. */}
      {FEATURES.chat && <ChatDock />}
    </>
  );
}
