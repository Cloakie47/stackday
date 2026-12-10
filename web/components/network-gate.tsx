import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { isHiddenRoute } from "@/lib/network";

/** Server-side gate for a page that does not exist on this network (lib/network.ts hiddenRoutes): 404. */
export function NetworkGate({ route, children }: { route: string; children: ReactNode }) {
  if (isHiddenRoute(route)) notFound();
  return children;
}
