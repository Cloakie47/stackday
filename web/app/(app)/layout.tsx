import { ChatDock } from "@/components/chat/chat-dock";
import { Shell } from "@/components/shell";
import { CHAT_ON } from "@/lib/chat/version";

export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Shell>{children}</Shell>
      {/* Test network only (issue #108): no dock, and /api/chat refuses, anywhere else. */}
      {CHAT_ON ? <ChatDock /> : null}
    </>
  );
}
