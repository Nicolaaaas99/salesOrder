import { useMemo, useState } from "react";
import { RotateCcw } from "lucide-react";
import { adminApi, type AccessSetup, type AdminUserRow, type RightInfo } from "../api/client";
import { backdropClose } from "../utils/backdrop";
import { extractErrorMsg } from "../utils/format";

/**
 * Users & Roles → access rights (ADMIN only; backend admin.py enforces).
 *  - UserAccessModal: one user's rights — the role's defaults, with this
 *    user's own changes on top ("custom"), or reset to the role.
 *  - RoleDefaultsModal: what every Agent / Supervisor gets unless changed
 *    on the user.
 * Admins always have every right. Having one right can include another
 * (IMPLIED, same as backend auth.IMPLIES).
 */

/** Same as backend auth.IMPLIES. */
const IMPLIED: Record<string, string[]> = {
  "pricing.approve": ["pricing.draft"],
  "deals.approve": ["deals.draft"],
  "analytics.csh.edit": ["analytics.csh"],
};

function impliedBy(key: string, chosen: Set<string>): string | null {
  for (const [k, extra] of Object.entries(IMPLIED)) if (chosen.has(k) && extra.includes(key)) return k;
  return null;
}

function byArea(rights: RightInfo[]): [string, RightInfo[]][] {
  const out = new Map<string, RightInfo[]>();
  rights.forEach((r) => out.set(r.area, [...(out.get(r.area) ?? []), r]));
  return [...out.entries()];
}

export function UserAccessModal({
  user,
  setup,
  onClose,
  onSaved,
}: {
  user: AdminUserRow;
  setup: AccessSetup;
  onClose: () => void;
  onSaved: (row: AdminUserRow) => void;
}) {
  const role = (user.role ?? "AGENT") as "AGENT" | "SUPERVISOR";
  const roleDefaults = useMemo(() => new Set(setup.role_defaults[role] ?? []), [setup, role]);
  // What's ticked: the role's defaults with this user's own changes.
  const [chosen, setChosen] = useState<Set<string>>(() => {
    const s = new Set(roleDefaults);
    Object.entries(user.right_overrides ?? {}).forEach(([k, v]) => (v ? s.add(k) : s.delete(k)));
    return s;
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const changed = setup.rights.filter((r) => chosen.has(r.key) !== roleDefaults.has(r.key));

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const overrides: Record<string, boolean> = {};
      changed.forEach((r) => (overrides[r.key] = chosen.has(r.key)));
      onSaved(await adminApi.setUserRights(user.app_user_id!, overrides));
    } catch (e) {
      setError(extractErrorMsg(e, "Could not save the access"));
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal" style={{ minWidth: 560, maxWidth: 640 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">
            Access — {user.agent_name}{" "}
            <span className="text-xs font-normal text-gray-500">({role === "AGENT" ? "Agent" : "Supervisor"})</span>
          </h2>
        </div>
        <p className="text-xs text-gray-600">
          Ticked = has access. Starts from the {role === "AGENT" ? "Agent" : "Supervisor"} defaults; anything you
          change here is marked <span className="font-semibold text-violet-700">custom</span> and stays even when the
          role's defaults change.
        </p>
        <RightsChecklist
          rights={setup.rights}
          chosen={chosen}
          onToggle={(k) =>
            setChosen((prev) => {
              const n = new Set(prev);
              n.has(k) ? n.delete(k) : n.add(k);
              return n;
            })
          }
          note={(k) =>
            chosen.has(k) !== roleDefaults.has(k) ? (
              <span className="text-[10px] font-semibold text-violet-700">
                custom (role: {roleDefaults.has(k) ? "on" : "off"})
              </span>
            ) : null
          }
        />
        {error && <div className="mt-2 text-sm text-red-700">{error}</div>}
        <div className="flex items-center justify-end gap-2 mt-3">
          <button
            className="btn btn-ghost mr-auto"
            onClick={() => setChosen(new Set(roleDefaults))}
            disabled={busy || changed.length === 0}
            title="Use the role's defaults for everything"
          >
            <RotateCcw className="w-4 h-4" /> Reset to role
          </button>
          <button className="btn btn-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn btn-primary" onClick={save} disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}

export function RoleDefaultsModal({
  setup,
  onClose,
  onSaved,
}: {
  setup: AccessSetup;
  onClose: () => void;
  onSaved: (setup: AccessSetup) => void;
}) {
  const [role, setRole] = useState<"AGENT" | "SUPERVISOR">("AGENT");
  const [chosen, setChosen] = useState<Record<string, Set<string>>>(() => ({
    AGENT: new Set(setup.role_defaults.AGENT ?? []),
    SUPERVISOR: new Set(setup.role_defaults.SUPERVISOR ?? []),
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const builtIn = new Set(setup.built_in_defaults[role] ?? []);
  const current = chosen[role];

  async function save() {
    setBusy(true);
    setError(null);
    try {
      let next = setup;
      for (const r of ["AGENT", "SUPERVISOR"] as const) {
        const before = new Set(setup.role_defaults[r] ?? []);
        const now = chosen[r];
        const same = before.size === now.size && [...now].every((k) => before.has(k));
        if (!same) next = await adminApi.setRoleDefaults(r, [...now]);
      }
      onSaved(next);
    } catch (e) {
      setError(extractErrorMsg(e, "Could not save the role defaults"));
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal" style={{ minWidth: 560, maxWidth: 640 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">Role Defaults</h2>
        </div>
        <p className="text-xs text-gray-600">
          What every user on the role gets, unless you change it on the user (their "custom" access stays). Admins
          always have everything.
        </p>
        <div className="inline-flex rounded border border-gray-300 overflow-hidden text-xs mt-2 w-fit">
          {(["AGENT", "SUPERVISOR"] as const).map((r, i) => (
            <button
              key={r}
              onClick={() => setRole(r)}
              className={`px-3 py-1 ${i > 0 ? "border-l border-gray-300" : ""} ${
                role === r ? "bg-blue-600 text-white font-semibold" : "bg-white text-gray-700 hover:bg-gray-50"
              }`}
            >
              {r === "AGENT" ? "Agents" : "Supervisors"}
            </button>
          ))}
        </div>
        <RightsChecklist
          rights={setup.rights}
          chosen={current}
          onToggle={(k) =>
            setChosen((prev) => {
              const n = new Set(prev[role]);
              n.has(k) ? n.delete(k) : n.add(k);
              return { ...prev, [role]: n };
            })
          }
          note={(k) =>
            current.has(k) !== builtIn.has(k) ? (
              <span className="text-[10px] font-semibold text-violet-700">
                changed (standard: {builtIn.has(k) ? "on" : "off"})
              </span>
            ) : null
          }
        />
        {error && <div className="mt-2 text-sm text-red-700">{error}</div>}
        <div className="flex items-center justify-end gap-2 mt-3">
          <button
            className="btn btn-ghost mr-auto"
            onClick={() => setChosen((prev) => ({ ...prev, [role]: new Set(builtIn) }))}
            disabled={busy}
            title="Back to the app's standard defaults for this role"
          >
            <RotateCcw className="w-4 h-4" /> Standard defaults
          </button>
          <button className="btn btn-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn btn-primary" onClick={save} disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}

function RightsChecklist({
  rights,
  chosen,
  onToggle,
  note,
}: {
  rights: RightInfo[];
  chosen: Set<string>;
  onToggle: (key: string) => void;
  note: (key: string) => React.ReactNode;
}) {
  return (
    <div className="mt-2 flex flex-col gap-2 max-h-[55vh] overflow-y-auto">
      {byArea(rights).map(([area, list]) => (
        <div key={area}>
          <div className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 mb-0.5">{area}</div>
          {list.map((r) => {
            const via = impliedBy(r.key, chosen);
            return (
              <label
                key={r.key}
                className={`flex items-center gap-2 px-1 py-0.5 text-sm rounded ${via ? "opacity-70" : "hover:bg-gray-50 cursor-pointer"}`}
                title={via ? `Included with "${rights.find((x) => x.key === via)?.label}"` : undefined}
              >
                <input
                  type="checkbox"
                  checked={chosen.has(r.key) || !!via}
                  disabled={!!via}
                  onChange={() => onToggle(r.key)}
                />
                <span>{r.label}</span>
                {via && <span className="text-[10px] text-gray-500">included</span>}
                <span className="ml-auto">{note(r.key)}</span>
              </label>
            );
          })}
        </div>
      ))}
    </div>
  );
}
