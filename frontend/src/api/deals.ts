/**
 * Volume Discount Contracts API (backend routers/deals.py, services/deals.py).
 */
import { http, printOrDownload, type PrintFormat } from "./client";

export type TargetType = "CUSTOMER" | "GROUP";
export type InclExcl = "I" | "E";
export type DealStatus = "ACTIVE" | "FUTURE" | "EXPIRED";
export type LoadStatus = "DRAFT" | "SUBMITTED" | "APPLIED" | "CANCELLED";

export type ContractSummary = {
  id: number;
  target_type: TargetType;
  target_id: number;
  target_code: string;
  target_name: string;
  name: string;
  on_hold: boolean;
  description: string;
  modified_at: string | null;
  lines: number;
  active: number;
  future: number;
};

export type DealLine = {
  line_id: number;
  contract_id: number;
  stock_id: number;
  stock_code: string;
  description: string;
  eff: string;
  exp: string;
  status: DealStatus;
  price: number | null;
  mode: InclExcl;
  warning: string | null;
  list_incl?: number | null;
  /** Contract screen only (for the incl / excl box). */
  list_excl?: number | null;
  tax_rate?: number;
  pack_size?: number;
  item_group?: string;
  /** Prop Docs behind this deal line (2026-12-10). */
  prop_docs?: { id: number; number: string; title: string }[];
};

export type ContractDetail = ContractSummary & {
  price_list_id: number | null;
  price_list: string | null;
  deal_lines: DealLine[];
  pending_loads: { id: number; status: LoadStatus; description: string }[];
};

export type TargetHit = {
  target_type: TargetType;
  target_id: number;
  code: string;
  name: string;
  members?: number;
  group_code?: string;
  contract_id: number | null;
};

export type LoadTarget = { target_type: TargetType; target_id: number; code: string; name: string; contract_id?: number | null };

export type DealCatalogItem = {
  stock_id: number;
  code: string;
  description: string;
  item_group: string;
  pack_size: number;
  tax_rate: number;
  cost: number | null;
  list_incl?: number | null;
  list_excl?: number | null;
  deals?: DealLine[];
};

export type DealCatalog = {
  reference: (LoadTarget & { price_list_id: number | null; price_list: string | null; contract_id: number | null }) | null;
  items: DealCatalogItem[];
};

/** What a deal load does (2026-12-06): NEW = new deals; the others change a
 *  contract's existing deals. */
export type LoadKind = "NEW" | "EDIT" | "PRICE" | "DATES" | "END" | "REMOVE";

export type LoadSummary = {
  id: number;
  kind?: LoadKind;
  description: string;
  status: LoadStatus;
  eff: string;
  exp: string;
  incl_excl: InclExcl;
  adjust_note: string;
  targets: string;
  target_count: number;
  lines: number;
  created_by: string;
  created_at: string | null;
  updated_by: string | null;
  updated_at: string | null;
  applied_by: string | null;
  applied_at: string | null;
  cancelled_by: string | null;
  cancelled_at: string | null;
  submitted_by: string | null;
  submitted_at: string | null;
  sent_back: boolean;
  sent_back_by: string | null;
  sent_back_at: string | null;
  sent_back_note: string | null;
  /** Changed since it was sent back, so it may be sent again. */
  revised?: boolean;
  /** Prop Doc numbers linked (2026-12-10). */
  prop_docs?: string;
  /** Made by the app itself (PO fix): no Prop Doc needed. */
  no_proposal_reason?: string | null;
};

export type LoadChange = {
  id: number;
  stock_id: number;
  stock_code: string;
  action: "SET" | "END";
  eff: string;
  exp: string | null;
  entered_as: "U" | "P" | null;
  incl_excl: InclExcl | null;
  entered_price: number | null;
  pack_size: number | null;
  unit_price: number | null;
  unit_incl: number | null;
  unit_excl: number | null;
  tax_rate: number;
  adjust_pct: number | null;
  /** The contract's deal line this change is for (one ticked deal); null = the item's deals. */
  line_id?: number | null;
  submitted_price: number | null;
  submitted_exp: string | null;
  changed_at_approval: boolean;
};

export type WriteLogRow = {
  id: number;
  batch_id: number | null;
  contract_id: number;
  target_code: string;
  action: string;
  line_id: number | null;
  stock_code: string | null;
  old_eff: string | null;
  old_exp: string | null;
  new_eff: string | null;
  new_exp: string | null;
  old_price: number | null;
  new_price: number | null;
  mode: InclExcl | null;
  note: string | null;
  by: string;
  at: string | null;
};

export type LoadEvent = { event: string; by: string; at: string | null; note: string | null };

export type LoadDetail = LoadSummary & {
  target_list: LoadTarget[];
  changes: LoadChange[];
  removed_at_approval: { stock_id: number; eff: string; stock_code: string; action: string; unit_price: number | null }[];
  history: LoadEvent[];
  write_log: WriteLogRow[];
  written?: Record<string, number>;
};

export type PlanAction = {
  action: "ADD" | "SPLIT" | "END" | "MOVE" | "SHORTEN" | "DELETE" | "KEEP" | "NONE";
  line_id?: number | null;
  copy_of?: number | null;
  change_id?: number | null;
  old_eff?: string;
  old_exp?: string;
  new_eff?: string;
  new_exp?: string;
  price?: number;
  mode?: InclExcl;
  note?: string;
  /** An extension approved after the deal ended (2026-12-14): the days
   *  between its old end and today, already past, that it now covers too. */
  past_from?: string;
  past_to?: string;
};

export type LoadPreview = {
  targets: (LoadTarget & { contract_id: number | null; on_hold?: boolean; items: { stock_id: number; stock_code: string; actions: PlanAction[] }[] })[];
  counts: Record<string, number>;
};

export type LineIn = {
  stock_id: number;
  action: "SET" | "END";
  eff?: string | null;
  exp?: string | null;
  entered_as?: "U" | "P" | null;
  incl_excl?: InclExcl | null;
  entered_price?: number | null;
  adjust_pct?: number | null;
  line_id?: number | null;
};

export type LoadSave = {
  description: string;
  eff: string;
  exp: string;
  incl_excl: InclExcl;
  adjust_note?: string | null;
  targets: { target_type: TargetType; target_id: number }[];
  changes: LineIn[];
};

export const dealsApi = {
  contracts: (q?: string) => http.get<ContractSummary[]>("/deals/contracts", { params: { q } }).then((r) => r.data),
  contract: (id: number) => http.get<ContractDetail>(`/deals/contracts/${id}`).then((r) => r.data),
  contractLog: (id: number) => http.get<WriteLogRow[]>(`/deals/contracts/${id}/log`).then((r) => r.data),
  /** The contract's deals running on / after onDate, excl and incl: A4
   *  landscape PDF (new tab) or Excel. */
  printContract: (id: number, name: string, format: PrintFormat, onDate?: string) =>
    printOrDownload(`/deals/contracts/${id}/print`, { on_date: onDate }, format, `Deals ${name}`),
  createContract: (body: { target_type: TargetType; target_id: number; name: string; on_hold: boolean; description: string }) =>
    http.post<ContractDetail>("/deals/contracts", body).then((r) => r.data),
  updateContract: (id: number, body: { name: string; on_hold: boolean; description: string }) =>
    http.put<ContractDetail>(`/deals/contracts/${id}`, body).then((r) => r.data),
  targets: (q: string) => http.get<TargetHit[]>("/deals/targets", { params: { q } }).then((r) => r.data),
  catalog: (params: { target_type?: TargetType; target_id?: number; on_date?: string; stock_ids?: number[] }) =>
    http.get<DealCatalog>("/deals/catalog", { params }).then((r) => r.data),
  loads: (status?: string) => http.get<LoadSummary[]>("/deals/loads", { params: { status } }).then((r) => r.data),
  createLoad: (body: Omit<LoadSave, "changes" | "adjust_note"> & { kind?: Exclude<LoadKind, "NEW"> }) => http.post<LoadDetail>("/deals/loads", body).then((r) => r.data),
  load: (id: number) => http.get<LoadDetail>(`/deals/loads/${id}`).then((r) => r.data),
  saveLoad: (id: number, body: LoadSave) => http.put<LoadDetail>(`/deals/loads/${id}`, body).then((r) => r.data),
  preview: (id: number) => http.get<LoadPreview>(`/deals/loads/${id}/preview`).then((r) => r.data),
  submit: (id: number) => http.post<LoadDetail>(`/deals/loads/${id}/submit`).then((r) => r.data),
  withdraw: (id: number) => http.post<LoadDetail>(`/deals/loads/${id}/withdraw`).then((r) => r.data),
  sendBack: (id: number, note: string) => http.post<LoadDetail>(`/deals/loads/${id}/return`, { note }).then((r) => r.data),
  approve: (id: number) => http.post<LoadDetail>(`/deals/loads/${id}/approve`).then((r) => r.data),
  cancel: (id: number) => http.post<LoadDetail>(`/deals/loads/${id}/cancel`).then((r) => r.data),
  deleteLoad: (id: number) => http.delete(`/deals/loads/${id}`),
};
