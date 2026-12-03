import { useState } from "react";
import {
  BarChart3,
  ClipboardList,
  FileClock,
  FileText,
  LogOut,
  PanelLeftClose,
  PanelLeftOpen,
  Shield,
  Tags,
  UserCircle,
  Warehouse,
  type LucideIcon,
} from "lucide-react";
import { WarehouseSwitcher } from "./WarehouseSwitcher";
import { useAuth } from "../context/AuthContext";

export type SidebarItem = {
  id: string;
  label: string;
  icon: LucideIcon;
  /** Count shown on the item (0 / undefined = none). */
  badge?: number;
  badgeTitle?: string;
};

export const SIDEBAR_ICONS = {
  assistant: ClipboardList,
  order: FileText,
  pricing: Tags,
  overview: BarChart3,
  users: Shield,
} as const;

const COLLAPSED_KEY = "sidebar:collapsed";

/**
 * Left-hand navigation (replaces the old top tabs, 2026-12-03): the screens,
 * then Drafts, the warehouse, the user and Sign out at the bottom. Collapses
 * to icons (remembered per browser) to give the screens more width.
 */
export function AppSidebar({
  items,
  active,
  onPick,
  draftsCount,
  onOpenDrafts,
}: {
  items: SidebarItem[];
  active: string;
  onPick: (id: string) => void;
  draftsCount: number;
  onOpenDrafts: () => void;
}) {
  const { username, role, logout, defaultWarehouseCode } = useAuth();
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSED_KEY) === "1");
  const toggle = () =>
    setCollapsed((c) => {
      localStorage.setItem(COLLAPSED_KEY, c ? "0" : "1");
      return !c;
    });

  const row = (on: boolean) =>
    `relative flex items-center gap-2.5 w-full rounded-md text-[13px] transition-colors ${
      collapsed ? "justify-center h-9" : "px-2.5 h-9"
    } ${on ? "bg-blue-50 text-blue-700 font-semibold" : "text-gray-700 hover:bg-gray-100"}`;

  const badge = (n: number | undefined, title?: string) =>
    !n ? null : collapsed ? (
      <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-red-500" title={`${n} ${title ?? ""}`} />
    ) : (
      <span
        className="ml-auto min-w-[18px] h-[18px] px-1 rounded-full bg-red-500 text-white text-[10px] font-bold leading-[18px] text-center"
        title={title ? `${n} ${title}` : undefined}
      >
        {n}
      </span>
    );

  return (
    <aside
      className={`flex-shrink-0 h-full flex flex-col border-r border-gray-200 bg-white transition-[width] duration-150 ${
        collapsed ? "w-14" : "w-52"
      }`}
    >
      <div className={`flex items-center h-11 flex-shrink-0 ${collapsed ? "justify-center" : "px-3"}`}>
        {!collapsed && <span className="text-sm font-bold text-gray-800">Sales Order</span>}
        <button
          onClick={toggle}
          className={`${collapsed ? "" : "ml-auto"} p-1.5 rounded text-gray-500 hover:bg-gray-100 hover:text-gray-800`}
          title={collapsed ? "Expand the menu" : "Collapse the menu"}
        >
          {collapsed ? <PanelLeftOpen className="w-4 h-4" /> : <PanelLeftClose className="w-4 h-4" />}
        </button>
      </div>

      <nav className="flex-1 overflow-y-auto px-2 py-1 flex flex-col gap-0.5">
        {items.map((it) => {
          const Icon = it.icon;
          return (
            <button
              key={it.id}
              className={row(active === it.id)}
              onClick={() => onPick(it.id)}
              title={collapsed ? it.label : undefined}
            >
              <Icon className="w-4 h-4 flex-shrink-0" />
              {!collapsed && <span className="truncate">{it.label}</span>}
              {badge(it.badge, it.badgeTitle)}
            </button>
          );
        })}
      </nav>

      <div className="flex-shrink-0 border-t border-gray-200 px-2 py-2 flex flex-col gap-1">
        <button className={row(false)} onClick={onOpenDrafts} title="Orders you saved as a draft">
          <FileClock className="w-4 h-4 flex-shrink-0" />
          {!collapsed && <span>Drafts</span>}
          {badge(draftsCount, "draft orders")}
        </button>
        {collapsed ? (
          <button
            className={row(false)}
            onClick={toggle}
            title={`Warehouse: ${defaultWarehouseCode ?? "—"} (expand the menu to switch)`}
          >
            <Warehouse className="w-4 h-4" />
          </button>
        ) : (
          <div className="px-2.5 py-1.5">
            <WarehouseSwitcher />
          </div>
        )}
        <div
          className={`flex items-center gap-2 ${collapsed ? "flex-col" : "px-2.5 py-1"}`}
          title={collapsed ? `${username}${role ? ` (${role.toLowerCase()})` : ""}` : undefined}
        >
          <UserCircle className="w-5 h-5 text-gray-400 flex-shrink-0" />
          {!collapsed && (
            <div className="min-w-0 leading-tight">
              <div className="text-[13px] font-medium text-gray-800 truncate">{username}</div>
              {role && <div className="text-[10px] font-semibold uppercase tracking-wide text-gray-500">{role}</div>}
            </div>
          )}
          <button
            onClick={logout}
            className={`${collapsed ? "" : "ml-auto"} p-1.5 rounded text-gray-500 hover:bg-red-50 hover:text-red-600`}
            title="Sign out"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </div>
    </aside>
  );
}
