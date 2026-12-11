/**
 * Proposal Documents API (backend routers/proposals.py, services/proposals.py,
 * 2026-12-10): the customer's proposal (a number + PDFs) behind deal loads
 * and price batches.
 */
import { http } from "./client";

export type ProposalTargetType = "CUSTOMER" | "GROUP" | "PRICELIST";

export type ProposalSummary = {
  id: number;
  number: string;
  title: string;
  target_type: ProposalTargetType | null;
  target_id: number | null;
  target_code: string | null;
  date_from: string | null;
  date_to: string | null;
  notes: string;
  /** PDFs (not removed). */
  files: number;
  /** Loads / batches / lines it's linked to. */
  used_by: number;
  created_by: string;
  created_at: string;
  updated_by: string | null;
  updated_at: string | null;
};

export type ProposalFile = {
  id: number;
  file_name: string;
  size: number;
  note: string;
  uploaded_by: string;
  uploaded_at: string;
  removed: boolean;
  removed_by: string | null;
  removed_at: string | null;
  removed_reason: string | null;
};

export type ProposalLink = {
  link_id: number;
  kind: "DEAL_LOAD" | "PRICE_BATCH" | "DEAL_LINE" | "LIST_PRICE";
  id: number;
  label: string;
  status?: string | null;
  effective_date?: string | null;
  contract_id?: number | null;
  price_list_id?: number;
  linked_by: string;
  linked_at: string;
};

/** What a Proposal Document backs, line by line (2026-12-10). */
export type ProposalLines = {
  list_prices: {
    link_id: number;
    price_list_id: number;
    price_list: string | null;
    stock_id: number;
    code: string;
    description: string;
    item_group: string;
    pack_size: number;
    tax_rate: number;
    whse: string | null;
    incl: number | null;
    excl: number | null;
    linked_by: string;
    linked_at: string;
  }[];
  deal_lines: ({
    link_id: number;
    line_id: number;
    missing?: boolean;
    contract_id?: number;
    target?: string;
    stock_code?: string;
    description?: string;
    eff?: string;
    exp?: string;
    status?: string;
    price?: number | null;
    mode?: "I" | "E";
  })[];
  price_batches: {
    link_id: number;
    id: number;
    description: string;
    status: string;
    effective_date: string;
    evo_date: string;
    lines: {
      price_list: string | null;
      code: string;
      description: string;
      entered_as: string;
      entered_price: number | null;
      incl_excl: string;
      new_incl: number | null;
      new_excl: number | null;
      old_incl: number | null;
      pack_size: number;
      apply_result: string | null;
    }[];
  }[];
  deal_loads: {
    link_id: number;
    id: number;
    description: string;
    status: string;
    eff: string;
    exp: string;
    targets: string;
    lines: {
      code: string;
      description: string;
      action: string;
      eff: string;
      exp: string | null;
      price: number | null;
      incl_excl: string | null;
      pack_size: number;
      tax_rate: number;
    }[];
  }[];
};

export type ProposalDetail = ProposalSummary & {
  file_list: ProposalFile[];
  links: ProposalLink[];
  lines: ProposalLines;
  /** Other Proposal Documents with the same number (a warning, not a block). */
  same_number: ProposalSummary[];
  /** Backs nothing approved yet: can be deleted (a mistake). */
  can_delete: boolean;
  /** Links taken off (kept on record). */
  removed_links: { link_id: number; what: string; removed_by: string; removed_at: string; reason: string }[];
  /** After an upload: duplicates found (same content, any name). */
  upload_notes?: string[];
};

export type ProposalStatus = "active" | "expired" | "all";
export type ProposalList = { rows: ProposalSummary[]; total: number; counts: { active: number; expired: number } };

/** A Prop Doc linked to a load / batch (its link id to unlink). */
export type LinkedProposal = ProposalSummary & { link_id: number };
/** The short form on a contract line / list price. `via` says where it comes
 *  from (2026-12-11): LINE = linked to that line itself (unlink there);
 *  PRICE_BATCH / DEAL_LOAD = through the batch / load that set the price. */
export type PropDocRef = {
  id: number;
  number: string;
  title: string;
  via?: "LINE" | "PRICE_BATCH" | "DEAL_LOAD";
  link_id?: number;
  batch_id?: number | null;
  /** The agreed period's end; `expired` = it has passed while this price /
   *  deal still carries it (amber chip). */
  date_to?: string | null;
  expired?: boolean;
};

export type ProposalIn = {
  number: string;
  title?: string | null;
  target_type?: ProposalTargetType | null;
  target_id?: number | null;
  target_code?: string | null;
  date_from?: string | null;
  date_to?: string | null;
  notes?: string | null;
};

export const proposalsApi = {
  /** Active ones by default; expired only when asked for. */
  list: (q?: string, status: ProposalStatus = "active") =>
    http.get<ProposalList>("/proposals", { params: { q: q || undefined, status } }).then((r) => r.data),
  remove: (id: number) => http.delete(`/proposals/${id}`).then((r) => r.data),
  get: (id: number) => http.get<ProposalDetail>(`/proposals/${id}`).then((r) => r.data),
  create: (body: ProposalIn) => http.post<ProposalDetail>("/proposals", body).then((r) => r.data),
  update: (id: number, body: ProposalIn) => http.put<ProposalDetail>(`/proposals/${id}`, body).then((r) => r.data),
  sameNumber: (number: string, exclude?: number) =>
    http.get<ProposalSummary[]>("/proposals/same-number", { params: { number, exclude } }).then((r) => r.data),
  upload: (id: number, files: File[], note?: string) => {
    const form = new FormData();
    files.forEach((f) => form.append("files", f));
    if (note) form.append("note", note);
    return http.post<ProposalDetail>(`/proposals/${id}/files`, form).then((r) => r.data);
  },
  removeFile: (fileId: number, reason: string) =>
    http.post(`/proposals/files/${fileId}/remove`, { reason }).then((r) => r.data),
  /** Open a PDF in a new tab (short-lived link; the tab opens first so
   *  popup blockers allow it), like Order Import's PO PDFs. */
  openFile: async (fileId: number) => {
    const tab = window.open("", "_blank");
    try {
      const { url } = (await http.post<{ url: string }>(`/proposals/files/${fileId}/link`)).data;
      if (tab) tab.location.href = url;
      else window.open(url, "_blank");
    } catch (e) {
      tab?.close();
      throw e;
    }
  },
  forBatch: (kind: "DEAL" | "PRICE", batchId: number) =>
    http.get<LinkedProposal[]>(`/proposals/for-batch/${kind}/${batchId}`).then((r) => r.data),
  link: (id: number, kind: "DEAL" | "PRICE", batchId: number) =>
    http.post(`/proposals/${id}/link`, { kind, batch_id: batchId }).then((r) => r.data),
  linkDealLines: (id: number, lineIds: number[]) =>
    http.post<{ linked: number }>(`/proposals/${id}/link-deal-lines`, { line_ids: lineIds }).then((r) => r.data),
  linkListPrices: (id: number, priceListId: number, stockIds: number[]) =>
    http
      .post<{ linked: number }>(`/proposals/${id}/link-list-prices`, { price_list_id: priceListId, stock_ids: stockIds })
      .then((r) => r.data),
  /** Take it off a draft (or one waiting for approval). */
  unlink: (linkId: number) => http.delete(`/proposals/links/${linkId}`).then((r) => r.data),
  /** Take it off approved prices / deals or existing lines: "proposals.unlink"
   *  right (supervisors), with a reason; kept on record. */
  unlinkWithReason: (linkId: number, reason: string) =>
    http.post(`/proposals/links/${linkId}/unlink`, { reason }).then((r) => r.data),
};
