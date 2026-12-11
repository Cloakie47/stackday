"use client";

import { useSearchParams } from "next/navigation";
import { FEATURES, USDC_LABEL } from "@/lib/network";
import { Suspense, useState, type ReactNode } from "react";
import { GiftBoxArt, OpenGiftSheet, boxTypeOf, GiftNotices } from "@/components/gifts/gift-box";
import { SendGift } from "@/components/gifts/send-gift";
import { useViewer } from "@/components/providers";
import { AssetStack, Badge, Button, Card, Empty, LoadError, Notice, PageHeader, PillTabs, Skeleton, TxStatus } from "@/components/ui";
import { BRAND } from "@/lib/brand";
import { GIFT_BOX, assetByToken, type Asset } from "@/lib/contracts";
import { fmtUsdc } from "@/lib/format";
import { buildDeclineCall, buildRevokeCall } from "@/lib/gifts/calls";
import { BOX_LABEL, KIND, MESSAGE_MAX, giftLinkPrefill, type BoxType } from "@/lib/gifts/mix";
import { useQueryClient } from "@tanstack/react-query";
import { STATE_LABEL, expiresIn, giftState, type GiftState } from "@/lib/gifts/status";
import { useGifts, useNowSeconds, type Gift } from "@/lib/gifts/useGifts";
import { useNames, useSession } from "@/lib/useAccount";
import { usePortfolio } from "@/lib/usePortfolio";
import { useTx } from "@/lib/useTx";

type Tab = "received" | "sent" | "send";

const TONE: Record<GiftState, "neutral" | "brand" | "grow" | "warn" | "danger"> = {
  pending: "brand",
  expired: "warn",
  opened: "grow",
  revoked: "neutral",
  declined: "neutral",
  refunded: "neutral",
  none: "neutral",
};

function legAssets(g: Gift): Asset[] {
  return g.legs.map((l) => assetByToken(l.token)).filter((a): a is Asset => !!a);
}

function GiftRow({
  g,
  who,
  now,
  message,
  hideMix,
  actions,
}: {
  g: Gift;
  who: string;
  now: number;
  message?: string;
  hideMix: boolean;
  actions?: ReactNode;
}) {
  const state = giftState(g, now);
  const assets = legAssets(g);
  const [peek, setPeek] = useState(false);
  const showMix = !hideMix || peek;
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 py-3.5">
      <div className="flex min-w-0 items-center gap-3">
        <div className="gift-stage shrink-0" data-phase="still">
          <GiftBoxArt small />
        </div>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-medium tabular-nums">${fmtUsdc(g.usdc)}</span>
            <span className="truncate text-ink-soft">{who}</span>
            <Badge tone={TONE[state]}>{STATE_LABEL[state]}</Badge>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted">
            <span>{boxTypeOf(g)}</span>
            {hideMix && !peek && assets.length > 0 && (
              <button type="button" className="hit font-semibold text-ink underline" onClick={() => setPeek(true)}>
                Peek inside
              </button>
            )}
            {showMix && assets.length > 0 && (
              <>
                <AssetStack assets={assets} size={16} />
                <span className="truncate">{g.legs.map((l) => `${assetByToken(l.token)?.name ?? "?"} ${l.weightBps / 100}%`).join(", ")}</span>
              </>
            )}
            {g.kind === KIND.Research && g.legs.length === 0 && <span>mix picked when opened</span>}
            {state === "pending" && <span>expires {expiresIn(g.expiresAt, now)}</span>}
            <span className="font-mono">#{g.id.toString()}</span>
          </div>
          {message && <p className="mt-1 truncate text-xs italic text-ink-soft">&ldquo;{message}&rdquo;</p>}
        </div>
      </div>
      {actions && <div className="flex flex-wrap items-start justify-end gap-2">{actions}</div>}
    </li>
  );
}

/**
 * Adds the note to a gift that was sent without one (or whose note failed to save). The server only accepts it from
 * the signed-in sender while the gift is unopened, once (app/api/gifts/route.ts).
 */
function AddMessage({ id, onSaved }: { id: bigint; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!open) {
    return (
      <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
        Add a message
      </Button>
    );
  }
  const trimmed = text.trim();
  async function save() {
    setBusy(true);
    setError(null);
    const res = await fetch("/api/gifts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: id.toString(), message: trimmed }) }).catch(() => null);
    const body = res ? ((await res.json().catch(() => ({}))) as { error?: string }) : {};
    setBusy(false);
    if (res?.ok) {
      setOpen(false);
      onSaved();
    } else {
      setError(body.error ?? "Network error. Try again.");
    }
  }
  return (
    <div className="flex w-full flex-col gap-1.5 sm:w-72">
      <input
        aria-label="Gift message"
        maxLength={MESSAGE_MAX}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Happy birthday!"
        className="min-h-9 w-full rounded-lg border border-line bg-transparent px-2.5 text-sm text-ink outline-none focus:border-ink-soft"
      />
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] text-muted tabular-nums">
          {trimmed.length}/{MESSAGE_MAX}
        </span>
        <span className="flex gap-2">
          <Button size="sm" variant="ghost" onClick={() => setOpen(false)} disabled={busy}>
            Cancel
          </Button>
          <Button size="sm" onClick={save} disabled={busy || trimmed.length === 0}>
            {busy ? "Saving" : "Save"}
          </Button>
        </span>
      </div>
      {error && <p className="text-xs text-danger">{error}</p>}
    </div>
  );
}

type Prefill = { usdc?: string; box?: BoxType };

/** Reads ?usdc= and ?box= (the chat's gift card links here) and opens the Send tab with them. */
function GiftsFromUrl() {
  const q = useSearchParams();
  const prefill = giftLinkPrefill(q.get("usdc"), q.get("box"));
  return <Gifts key={`${prefill.usdc ?? ""}|${prefill.box ?? ""}`} prefill={prefill} />;
}

export default function GiftsPage() {
  return (
    <Suspense fallback={<Gifts prefill={{}} />}>
      <GiftsFromUrl />
    </Suspense>
  );
}

function Gifts({ prefill }: { prefill: Prefill }) {
  const fromLink = prefill.usdc !== undefined || prefill.box !== undefined;
  const viewer = useViewer();
  const me = viewer.address;
  const gifts = useGifts(me);
  const portfolio = usePortfolio(me);
  const session = useSession();
  const now = useNowSeconds();
  const tx = useTx();
  const queryClient = useQueryClient();
  const names = useNames([...gifts.received.map((g) => g.sender), ...gifts.sent.map((g) => g.recipient)]);
  const [tab, setTab] = useState<Tab>(fromLink ? "send" : "received");
  // The gift being opened is kept here, outside the list, so the sheet stays while the list refreshes.
  const [opening, setOpening] = useState<Gift | null>(null);

  const pendingIn = gifts.received.filter((g) => giftState(g, now) === "pending");

  const canAct = viewer.canAct && !!GIFT_BOX;
  const signInForMessages = session.configured && !session.signedIn && (gifts.received.length > 0 || gifts.sent.length > 0);

  const sentTip = FEATURES.keeper ? "Until a gift is opened you can take it back. Unopened gifts come back to you on their own after they expire (the keeper refunds them daily on weekdays)." : "Until a gift is opened you can take it back. After it expires, take it back here: refunds are not automatic on this network.";
  const sentList = (
    <>
      {gifts.loading ? (
        <Skeleton className="h-16" />
      ) : gifts.sent.length === 0 && gifts.failed ? (
        <Empty>Could not load your gifts.</Empty>
      ) : gifts.sent.length === 0 ? (
        <Empty>You have not sent a gift yet.</Empty>
      ) : (
        <ul className="divide-y divide-line-soft">
          {gifts.sent.map((g) => {
            const state = giftState(g, now);
            return (
              <GiftRow
                key={g.id.toString()}
                g={g}
                who={`to ${names.display(g.recipient)}`}
                now={now}
                message={gifts.messages[g.id.toString()]}
                hideMix={state === "pending"}
                actions={
                  (state === "pending" || state === "expired") && canAct ? (
                    <>
                      {state === "pending" && session.signedIn && !gifts.messages[g.id.toString()] && (
                        <AddMessage id={g.id} onSaved={() => queryClient.invalidateQueries({ queryKey: ["gift-messages"] })} />
                      )}
                      <Button size="sm" variant="secondary" disabled={tx.state.busy} onClick={() => tx.run([buildRevokeCall(GIFT_BOX!, g.id)], "Taken back. The USDC is in your wallet again.")}>
                        {state === "expired" ? "Refund now" : "Revoke"}
                      </Button>
                    </>
                  ) : undefined
                }
              />
            );
          })}
        </ul>
      )}
    </>
  );

  return (
    <>
      <PageHeader title="Gifts" lead={`Send someone a box of stocks worth an amount of ${USDC_LABEL}. They open it into their own vault.`} />

      {!GIFT_BOX && <Notice tone="warn">Gift boxes are not deployed on this network yet.</Notice>}
      {!me && <Notice>Connect a wallet to send and open gifts.</Notice>}

      <PillTabs<Tab>
        ariaLabel="Gifts"
        value={tab}
        onChange={setTab}
        options={[
          { value: "received", label: pendingIn.length ? `Received (${pendingIn.length})` : "Received" },
          { value: "sent", label: "Sent" },
          { value: "send", label: "Send a gift" },
        ]}
      />

      {tab !== "send" && <LoadError show={gifts.failed} onRetry={() => void gifts.refetch()} what="all of your gifts" />}

      {signInForMessages && tab !== "send" && (
        <Notice>
          Messages are kept private.{" "}
          <button type="button" className="font-semibold underline" onClick={() => session.signIn()} disabled={session.busy}>
            Sign in with your wallet
          </button>{" "}
          to read them (a free signature).
        </Notice>
      )}

      {tab === "received" && (
        <Card title="Received" tip="Gifts sent to this wallet. Opening buys the mix straight into your own vault, as free stock you can sell or withdraw.">
          {gifts.loading ? (
            <Skeleton className="h-16" />
          ) : gifts.received.length === 0 && gifts.failed ? (
            <Empty>Could not load your gifts.</Empty>
          ) : gifts.received.length === 0 ? (
            <Empty>No gifts yet. Share your {BRAND.name} ID so friends can send you one.</Empty>
          ) : (
            <ul className="divide-y divide-line-soft">
              {gifts.received.map((g) => {
                const state = giftState(g, now);
                return (
                  <GiftRow
                    key={g.id.toString()}
                    g={g}
                    who={`from ${names.display(g.sender)}`}
                    now={now}
                    message={gifts.messages[g.id.toString()]}
                    hideMix={state === "pending"}
                    actions={
                      state === "pending" && canAct ? (
                        <>
                          <Button size="sm" variant="secondary" disabled={tx.state.busy} onClick={() => tx.run([buildDeclineCall(GIFT_BOX!, g.id)], "Declined. The USDC went back to the sender.")}>
                            Decline
                          </Button>
                          <Button size="sm" onClick={() => setOpening(g)}>
                            Open
                          </Button>
                        </>
                      ) : undefined
                    }
                  />
                );
              })}
            </ul>
          )}
          <TxStatus state={tx.state} />
        </Card>
      )}

      {tab === "sent" && (
        <Card title="Sent" tip={sentTip}>
          {sentList}
          <TxStatus state={tx.state} />
        </Card>
      )}

      {tab === "send" && (
        <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,0.85fr)]">
          <div className="min-w-0">
            {fromLink && (
              <Notice>
                Filled in from the chat: {[prefill.usdc && `${prefill.usdc} ${USDC_LABEL}`, prefill.box && BOX_LABEL[prefill.box]].filter(Boolean).join(", ")}. Choose who the gift is for, then
                check and send.
              </Notice>
            )}
            <SendGift me={viewer.canAct ? me : undefined} walletUsdc={portfolio.known.wallet ? portfolio.walletUsdc : undefined} onSent={() => gifts.refetch()} initial={prefill} />
          </div>
          {/* Desktop only: the Sent list beside the form, so the wide screen is not empty. Phones use the Sent tab. */}
          <div className="hidden lg:sticky lg:top-24 lg:block">
            <Card title="Sent" tip={sentTip}>
              {sentList}
              <TxStatus state={tx.state} />
            </Card>
          </div>
        </div>
      )}

      {tab !== "send" && <GiftNotices />}

      {opening && (
        <OpenGiftSheet
          key={opening.id.toString()}
          gift={opening}
          from={names.display(opening.sender)}
          message={gifts.messages[opening.id.toString()]}
          onClose={() => {
            setOpening(null);
            gifts.refetch();
          }}
        />
      )}
    </>
  );
}
