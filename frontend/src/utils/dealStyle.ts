/**
 * One colour per deal kind, used everywhere the app shows one (2026-12-06):
 *  - Customer deal: emerald green
 *  - Group deal:    pink (used nowhere else in the app, so it can't be
 *                   confused with blue = future price, violet = changed,
 *                   amber = warning, red = error)
 * The Customer / Group chips on the deal screens, the Order Assistant's deal
 * badges, Price Review's source chip and the price dots on order lines all
 * take their colours from here, so they always match.
 */
export type DealKind = "CUSTOMER" | "GROUP";

export const DEAL_STYLE: Record<DealKind, { chip: string; dot: string; text: string; label: string }> = {
  CUSTOMER: {
    chip: "bg-emerald-100 text-emerald-800 border-emerald-200",
    dot: "bg-emerald-500",
    text: "text-emerald-800",
    label: "Customer deal",
  },
  GROUP: {
    chip: "bg-pink-100 text-pink-800 border-pink-200",
    dot: "bg-pink-500",
    text: "text-pink-800",
    label: "Group deal",
  },
};

/** "Customer Deal" / "Group Deal" (the price resolver's source) → its kind. */
export function dealKindOf(priceSource: string | null | undefined): DealKind | null {
  if (priceSource === "Customer Deal") return "CUSTOMER";
  if (priceSource === "Group Deal") return "GROUP";
  return null;
}
