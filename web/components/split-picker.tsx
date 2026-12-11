"use client";

import { useState } from "react";
import { AssetIcon, Chip, Field, cx } from "@/components/ui";
import type { Asset } from "@/lib/contracts";
import { MAX_SPLIT_ASSETS, nudgeWeight, toggleAsset, weightsOf, type Split } from "@/lib/split";

const SHARES = [
  { pct: 0, label: "None" },
  { pct: 10, label: "10%", hint: "A good start" },
  { pct: 20, label: "20%", hint: "Builds faster" },
];

/** A custom share as typed: up to 100, with at most 2 decimals. "", "12." and ".5" are allowed while typing. */
const SHARE_TEXT = /^\d{0,3}(\.\d{0,2})?$/;

const KIND_LABEL: Record<Asset["kind"], string> = { stock: "Stock", fund: "Fund", commodity: "Gold", crypto: "Crypto" };

/**
 * One way to choose a payday split, used by Claim (normal pay) and Collect (private pay):
 * 1. how much goes to work (None, 10%, 20% or a custom percent),
 * 2. which assets (tap to add, up to 6),
 * 3. split evenly, or adjust each asset's share of the invested part.
 */
export function SplitPicker({
  value,
  onChange,
  assets,
  label = "How much of this pay goes to work?",
}: {
  value: Split;
  onChange: (s: Split) => void;
  assets: Asset[];
  label?: string;
}) {
  const [custom, setCustom] = useState(!SHARES.some((s) => s.pct === value.pct));
  const [adjust, setAdjust] = useState(!!value.weights);
  // The custom field keeps its own text, so "12." and an empty field can be typed. The share only changes on a
  // valid number; an empty field keeps the last share (and the section below) until the field loses focus.
  const [text, setText] = useState(value.pct ? String(value.pct) : "");
  const [seenPct, setSeenPct] = useState(value.pct);
  if (value.pct !== seenPct) {
    // Changed from outside (a chip, a saved split): follow it, unless it is what is being typed ("12." is 12).
    setSeenPct(value.pct);
    if (Number(text) !== value.pct) setText(value.pct ? String(value.pct) : "");
  }
  const weights = weightsOf(value);
  const chosen = value.symbols.map((s) => assets.find((a) => a.symbol === s)).filter((a): a is Asset => !!a);

  return (
    <div className="space-y-5">
      <div>
        <h3 className="text-sm font-semibold">{label}</h3>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {SHARES.map((s) => (
            <Chip
              key={s.pct}
              active={!custom && value.pct === s.pct}
              onClick={() => {
                setCustom(false);
                onChange({ ...value, pct: s.pct, symbols: s.pct > 0 && value.symbols.length === 0 ? [assets[0].symbol] : value.symbols });
              }}
            >
              {s.label}
              {s.hint && <span className="font-normal text-muted">{s.hint}</span>}
            </Chip>
          ))}
          <Chip active={custom} onClick={() => setCustom(true)}>
            Custom
          </Chip>
          {custom && (
            <div className="w-28">
              <Field
                label="Share"
                inputMode="decimal"
                placeholder="15"
                suffix="%"
                value={text}
                onChange={(e) => {
                  const raw = e.target.value.trim().replace(",", ".");
                  if (!SHARE_TEXT.test(raw)) return;
                  const n = Number(raw);
                  if (n > 100) return;
                  setText(raw);
                  if (raw === "" || raw === "." || !Number.isFinite(n) || n === value.pct) return;
                  onChange({ ...value, pct: n, symbols: n > 0 && value.symbols.length === 0 ? [assets[0].symbol] : value.symbols });
                }}
                onBlur={() => {
                  if ((text === "" || text === "." ? NaN : Number(text)) !== value.pct) setText(value.pct ? String(value.pct) : "");
                }}
              />
            </div>
          )}
        </div>
      </div>

      {/* Kept while Custom is open, so typing through "" or "0" does not make the page jump. */}
      {(value.pct > 0 || custom) && (
        <div>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-sm font-semibold">Spread it across</h3>
            <span className="text-xs text-muted">
              {value.symbols.length} of up to {MAX_SPLIT_ASSETS} chosen
            </span>
          </div>
          <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label="Assets to buy">
            {assets.map((a) => {
              const on = value.symbols.includes(a.symbol);
              const full = !on && value.symbols.length >= MAX_SPLIT_ASSETS;
              return (
                <button
                  key={a.symbol}
                  type="button"
                  aria-pressed={on}
                  disabled={full}
                  onClick={() => onChange(toggleAsset(value, a.symbol))}
                  aria-label={full ? `${a.name}. Up to ${MAX_SPLIT_ASSETS} assets per payday.` : undefined}
                  className={cx(
                    "flex min-h-11 items-center gap-2 rounded-full border py-1 pl-1 pr-3 text-[13px] font-medium transition-colors disabled:opacity-40 sm:min-h-9",
                    on
                      ? "border-[color-mix(in_srgb,var(--brand)_45%,transparent)] bg-brand-soft text-ink"
                      : "border-line bg-popover text-ink-soft hover:bg-hover",
                  )}
                >
                  <AssetIcon asset={a} size={24} />
                  {a.name}
                  {on && (
                    <span className="text-brand-ink" aria-hidden>
                      ✓
                    </span>
                  )}
                  <span className="text-[11px] font-normal text-muted">
                    {KIND_LABEL[a.kind]}
                    {a.borrowable ? "" : " · invest only"}
                  </span>
                </button>
              );
            })}
          </div>

          {chosen.length > 0 && (
            <div className="mt-4 rounded-2xl border border-line bg-popover px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[13px] text-muted">{adjust ? "Your split" : "Split evenly"}</span>
                {chosen.length > 1 && (
                  <button
                    type="button"
                    className="min-h-9 text-xs font-semibold text-ink hover:text-brand-ink"
                    onClick={() => {
                      if (adjust) onChange({ ...value, weights: undefined });
                      setAdjust(!adjust);
                    }}
                  >
                    {adjust ? "Back to even" : "Adjust"}
                  </button>
                )}
              </div>
              <div className="mt-2 space-y-1.5">
                {chosen.map((a) => {
                  const w = weights[a.symbol] ?? 0;
                  return (
                    <div key={a.symbol} className="flex items-center justify-between gap-3 text-[13px]">
                      <span className="flex items-center gap-2">
                        <AssetIcon asset={a} size={20} /> {a.name}
                      </span>
                      <span className="flex items-center gap-1.5">
                        {adjust && (
                          <button
                            type="button"
                            aria-label={`Less ${a.name}`}
                            disabled={w <= 0}
                            onClick={() => onChange(nudgeWeight(value, a.symbol, -5))}
                            className="grid h-11 w-11 place-items-center rounded-[10px] border border-line bg-surface leading-none hover:bg-hover disabled:opacity-30 sm:h-8 sm:w-8"
                          >
                            −
                          </button>
                        )}
                        <span className="whitespace-nowrap text-right tabular-nums">
                          {Math.round(w)}% · {((value.pct * w) / 100).toFixed(1)}% of pay
                        </span>
                        {adjust && (
                          <button
                            type="button"
                            aria-label={`More ${a.name}`}
                            disabled={w >= 100}
                            onClick={() => onChange(nudgeWeight(value, a.symbol, 5))}
                            className="grid h-11 w-11 place-items-center rounded-[10px] border border-line bg-surface leading-none hover:bg-hover disabled:opacity-30 sm:h-8 sm:w-8"
                          >
                            +
                          </button>
                        )}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
