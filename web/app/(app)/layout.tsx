import { ChatDock } from "@/components/chat/chat-dock";
import { Shell } from "@/components/shell";
import { CHAT_ON } from "@/lib/chat/version";
import { NETWORK } from "@/lib/network";

export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      {NETWORK.pilot?.paused && (
        <div role="status" className="bg-warn-soft px-4 py-2 text-center text-[13px] font-medium text-warn">
          New deposits, borrows and buys are paused on this pilot. Claim, repay and withdraw still work.
        </div>
      )}
      <Shell>{children}</Shell>
      {/* Test network only (issue #108): no dock, and /api/chat refuses, anywhere else. */}
      {CHAT_ON ? <ChatDock /> : null}
    </>
  );
}
