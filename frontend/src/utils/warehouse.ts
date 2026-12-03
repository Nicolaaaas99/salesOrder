import { useEffect, useRef } from "react";
import { api } from "../api/client";
import type { LineRow } from "../components/LineItemsGrid";
import { useAuth } from "../context/AuthContext";
import { resolvedPriceSource } from "./history";
import { hasRight } from "./permissions";

/** Who may switch their own warehouse: the "warehouse.switch" right
 *  (backend: services/dc_warehouse.py). Everyone else's is set on Users &
 *  Roles. Kept in the app's own users table — never Evolution. */
export function canChooseWarehouse(rights: readonly string[] | null | undefined): boolean {
  return hasRight(rights, "warehouse.switch");
}


/** When a supervisor switches warehouse mid-order, move the order's lines
 *  that were on the old warehouse to the new one and re-price them there
 *  (pricing is per warehouse). Pass enabled=false for a loaded existing
 *  order — its saved lines keep their warehouse. */
export function useMoveLinesOnWarehouseSwitch(
  lines: LineRow[],
  setLines: (updater: (prev: LineRow[]) => LineRow[]) => void,
  account: string | null | undefined,
  enabled: boolean,
  /** The order's delivery date (prices follow it); defaults to the session date. */
  priceDate?: string | null,
) {
  const { defaultWarehouseCode, sessionDate: authSessionDate } = useAuth();
  const sessionDate = priceDate || authSessionDate;
  const prev = useRef(defaultWarehouseCode);
  useEffect(() => {
    const from = prev.current;
    const to = defaultWarehouseCode;
    prev.current = to;
    if (!enabled || !from || !to || from === to) return;
    const moving = lines.filter((l) => l.warehouse_code === from);
    if (moving.length === 0) return;
    const move = (l: LineRow) => (l.warehouse_code === from ? { ...l, warehouse_code: to } : l);
    const codes = [...new Set(moving.map((l) => l.stock_code).filter(Boolean))];
    if (!account || codes.length === 0 || !sessionDate) {
      setLines((cur) => cur.map(move));
      return;
    }
    api
      .getCustomerPrices(account, codes, sessionDate, to)
      .then((map) =>
        setLines((cur) =>
          cur.map((l) => {
            if (l.warehouse_code !== from) return l;
            const p = l.stock_code ? map[l.stock_code] : undefined;
            const excl = p?.excl_price ?? 0;
            return {
              ...l,
              warehouse_code: to,
              unit_price: excl,
              unit_price_incl: p?.incl_price ?? 0,
              price_source: resolvedPriceSource(l.stock_code, excl, p?.source ?? null),
              price_locked: excl > 0,
              is_fallback_warehouse: p?.is_fallback_warehouse ?? false,
              price_list_broken: p?.price_list_broken ?? false,
              scheduled_change_id: p?.scheduled_change_id ?? null,
              scheduled_from: p?.scheduled_from ?? null,
            };
          }),
        ),
      )
      // Prices couldn't be fetched: still move the lines, unpriced, so the
      // save is blocked until they are priced at the new warehouse.
      .catch(() =>
        setLines((cur) =>
          cur.map((l) =>
            l.warehouse_code === from
              ? { ...l, warehouse_code: to, unit_price: 0, unit_price_incl: 0, price_source: "None", price_locked: false, scheduled_change_id: null, scheduled_from: null }
              : l,
          ),
        ),
      );
    // Runs only when the warehouse changes; lines are read at that moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultWarehouseCode]);
}

/** The reason a NEW order for this customer can't be placed from this
 *  warehouse, or null. The customer card's DC (dc_warehouse_code) must be
 *  the warehouse the order is captured from; blank / unknown card DCs are
 *  not checked. Same rule as the server (services/dc_warehouse.py). */
export function dcMismatchMessage(
  customer: { name: string; dist_centre?: string; dc_warehouse_code?: string | null } | null | undefined,
  warehouse: string | null | undefined,
  rights: readonly string[] | null | undefined,
): string | null {
  const theirs = customer?.dc_warehouse_code;
  if (!customer || !theirs || !warehouse || theirs.toUpperCase() === warehouse.toUpperCase()) return null;
  const how = canChooseWarehouse(rights)
    ? `Switch to ${theirs}, or fix the customer's DC if their card is wrong`
    : "Ask a supervisor to fix the customer's DC (or capture it for you)";
  return (
    `${customer.name} is on DC ${customer.dist_centre ?? ""} (${theirs}) but you're capturing ` +
    `from ${warehouse}. ${how} before placing the order.`
  );
}
