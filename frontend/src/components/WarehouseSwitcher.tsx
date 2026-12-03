import { useEffect, useState } from "react";
import { Lock, Warehouse as WarehouseIcon } from "lucide-react";
import { api } from "../api/client";
import type { Warehouse } from "../api/types";
import { useAuth } from "../context/AuthContext";
import { canChooseWarehouse } from "../utils/warehouse";
import { extractErrorMsg } from "../utils/format";

/** Top-bar warehouse, shown as Evolution's warehouse code (01.HOF_MAK /
 *  01.HOF_POL). Users with "warehouse.switch" pick another in the dropdown to switch
 *  (an order being captured moves to it and is re-priced). Others see theirs
 *  locked — an admin sets it on Users & Roles. */
export function WarehouseSwitcher() {
  const { defaultWarehouseCode, rights, setDefaultWarehouseCode } = useAuth();
  const [choices, setChoices] = useState<Warehouse[]>([]);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const canChoose = canChooseWarehouse(rights);

  useEffect(() => {
    if (!canChoose) return;
    api.listDefaultWarehouseChoices().then(setChoices).catch(() => setChoices([]));
  }, [canChoose]);

  if (!canChoose) {
    return (
      <span
        className="flex items-center gap-1 text-xs text-gray-600"
        title={`Your warehouse: ${defaultWarehouseCode}. Only an admin can change it.`}
      >
        <WarehouseIcon className="w-3.5 h-3.5 text-gray-500" />
        <span className="font-mono font-semibold text-gray-800">{defaultWarehouseCode ?? "—"}</span>
        <Lock className="w-3 h-3 text-gray-400" />
      </span>
    );
  }

  async function change(code: string) {
    if (!code || code === defaultWarehouseCode || saving) return;
    setSaving(code);
    setError(null);
    try {
      await setDefaultWarehouseCode(code);
    } catch (e) {
      setError(extractErrorMsg(e, "Couldn't switch warehouse"));
    } finally {
      setSaving(null);
    }
  }

  return (
    <label
      className="flex items-center gap-1 text-xs text-gray-600"
      title={error ?? "The warehouse new orders are captured from"}
    >
      <WarehouseIcon className={`w-3.5 h-3.5 ${error ? "text-red-500" : "text-gray-500"}`} />
      <select
        value={defaultWarehouseCode ?? ""}
        onChange={(e) => change(e.target.value)}
        disabled={!!saving}
        className="border rounded px-1 py-0.5 text-xs bg-white font-semibold text-gray-800 font-mono"
        aria-label="Warehouse"
      >
        {!choices.some((w) => w.code === defaultWarehouseCode) && defaultWarehouseCode && (
          <option value={defaultWarehouseCode}>{defaultWarehouseCode}</option>
        )}
        {choices.map((w) => (
          <option key={w.code} value={w.code} title={w.description}>
            {w.code}
          </option>
        ))}
      </select>
    </label>
  );
}
