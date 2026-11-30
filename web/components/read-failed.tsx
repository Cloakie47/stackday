"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Button, Notice } from "@/components/ui";

/** Above a page's numbers when some of them could not be read: zeros below may not be true. */
export function ReadFailed({ failed }: { failed: boolean }) {
  const client = useQueryClient();
  if (!failed) return null;
  return (
    <div role="alert">
      <Notice tone="danger">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>Balances could not be read. The numbers below may be missing or wrong.</span>
          <Button size="sm" variant="secondary" onClick={() => void client.refetchQueries({ queryKey: ["readContracts"], type: "active" })}>
            Retry
          </Button>
        </div>
      </Notice>
    </div>
  );
}
