import { ChatDock } from "@/components/chat/chat-dock";
import { Shell } from "@/components/shell";
import { FEATURES } from "@/lib/network";

export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Shell>{children}</Shell>
      {/* The chat assistant is off on Base mainnet (issue #108, decision 3); /api/chat refuses there too. */}
      {FEATURES.chat && <ChatDock />}
    </>
  );
}
