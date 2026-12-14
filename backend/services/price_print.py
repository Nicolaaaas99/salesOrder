"""Printable price list and deal contract (2026-12-12, Phase 2b; landscape
with incl AND excl, plus Excel, 2026-12-13).

A PDF made here (fpdf2, the same as the Shoprite order PDF), A4 landscape,
opened in the browser to print or save; or the same rows as an Excel file
(openpyxl, real numbers and dates). On every PDF page: the company, the
title (price list or contract), the dates, printed on / by, and the column
headings. Items are grouped by category (item group), then code.

  * Price list: every item with a price above 0 in 01.HOF_MAK / 01.HOF_POL,
    unit and pack price, excl and incl.
    Warehouses with the same price = one line ("MAK + POL"); different
    prices = a line per warehouse, marked "differs".
  * Deal contract: its deals running on or after a date (today by default),
    each deal's unit and pack price excl and incl, worked out exactly as the
    price lookup does (services/deals.incl_excl).

Read-only: nothing is written anywhere. PERFORMANCE: on a click only; one
price list / one contract.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, datetime
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

from fpdf import FPDF
from sqlalchemy import text
from sqlalchemy.orm import Session

from services import deals as dl
from services import price_enquiry as pe
from services.pricing import price5

PRICE_EPS = 0.000005


def _t(s) -> str:
    """Text for the built-in (Latin-1) font: anything else becomes '?'."""
    return str(s if s is not None else "").encode("latin-1", "replace").decode("latin-1")


def fmt_price(x: Optional[float]) -> str:
    """As the screen (en-ZA): space thousands, comma decimals, 2 to 5 decimals."""
    if x is None:
        return ""
    s = f"{float(x):,.5f}"
    whole, dec = s.split(".")
    dec = dec.rstrip("0")
    dec = dec + "0" * (2 - len(dec)) if len(dec) < 2 else dec
    return f"{whole.replace(',', ' ')},{dec}"


def short_whse(code: str) -> str:
    return code.replace("01.HOF_", "")


def merge_warehouses(prices: Sequence[dict]) -> List[Tuple[List[str], dict, bool]]:
    """[(warehouse codes, price, differs)]: one entry when every warehouse
    has the same incl AND excl, else one per warehouse (differs=True)."""
    ps = [p for p in prices if p]
    if not ps:
        return []
    first = ps[0]
    same = all(abs(p["incl"] - first["incl"]) <= PRICE_EPS and abs(p["excl"] - first["excl"]) <= PRICE_EPS
               for p in ps)
    if same:
        return [([p["whse"] for p in ps], first, False)]
    return [([p["whse"]], p, len(ps) > 1) for p in ps]


def whse_label(codes: List[str]) -> str:
    return " + ".join(short_whse(c) for c in codes) if len(codes) > 1 else (codes[0] if codes else "")


# ---------------------------------------------------------------------------
# Layout (pure: data in, PDF bytes out)
# ---------------------------------------------------------------------------

@dataclass
class Column:
    title: str
    width: float                # mm on the PDF (A4 landscape: 273 mm between the margins)
    kind: str = "text"          # text / price / qty / date: how a value prints

    @property
    def align(self) -> str:
        return "R" if self.kind in ("price", "qty") else "C" if self.kind == "date" else "L"


@dataclass
class PrintDoc:
    company: str
    kind: str                   # "Price list" / "Deals"
    title: str
    meta: List[str]             # lines under the title (customer, dates, ...)
    printed: str                # "Printed 12/12/2026 14:30 by Albert"
    columns: List[Column]
    # (category, rows); a row holds raw values: str, float (price / qty) or
    # an ISO date string, formatted per column on the PDF.
    groups: List[Tuple[str, List[list]]] = field(default_factory=list)
    note: str = ""              # under the last row


def cell_text(col: Column, v) -> str:
    if v is None or v == "":
        return ""
    if col.kind == "price":
        return fmt_price(v)
    if col.kind == "qty":
        return f"{float(v):g}"
    if col.kind == "date":
        return _dmy(v)
    return str(v)


class _Doc(FPDF):
    def __init__(self, d: PrintDoc):
        super().__init__(orientation="L", unit="mm", format="A4")
        self.d = d
        self.set_margins(12, 10, 12)
        self.set_auto_page_break(auto=True, margin=14)
        self.alias_nb_pages()

    def header(self):
        d = self.d
        self.set_font("Helvetica", "B", 9)
        self.set_text_color(90)
        self.cell(0, 4, _t(d.company), new_x="LMARGIN", new_y="NEXT")
        self.set_text_color(0)
        self.set_font("Helvetica", "B", 14)
        self.cell(0, 7, _t(f"{d.kind}: {d.title}"), new_x="LMARGIN", new_y="NEXT")
        self.set_font("Helvetica", "", 8)
        for line in d.meta:
            self.cell(0, 4, _t(line), new_x="LMARGIN", new_y="NEXT")
        self.set_text_color(110)
        self.cell(0, 4, _t(d.printed), new_x="LMARGIN", new_y="NEXT")
        self.set_text_color(0)
        self.ln(1.5)
        self.set_font("Helvetica", "B", 8)
        self.set_fill_color(230)
        for c in d.columns:
            self.cell(c.width, 5.5, _t(c.title), border="B", align=c.align, fill=True)
        self.ln(5.5)

    def footer(self):
        self.set_y(-10)
        self.set_font("Helvetica", "", 7)
        self.set_text_color(110)
        self.cell(0, 4, _t(f"{self.d.kind}: {self.d.title}  -  page {self.page_no()} of {{nb}}"), align="C")
        self.set_text_color(0)


def render(d: PrintDoc) -> bytes:
    pdf = _Doc(d)
    pdf.set_title(_t(f"{d.kind}: {d.title}"))
    pdf.set_author("SOAssistant")
    pdf.set_creation_date(datetime(2026, 1, 1))
    pdf.add_page()
    row_h = 5
    total = sum(c.width for c in d.columns)
    if not d.groups:
        pdf.set_font("Helvetica", "I", 9)
        pdf.cell(total, 8, _t("Nothing to print."), new_x="LMARGIN", new_y="NEXT")
    for category, rows in d.groups:
        # A category heading never sits alone at the bottom of a page.
        if pdf.get_y() + 2 * row_h + 6 > pdf.page_break_trigger:
            pdf.add_page()
        pdf.ln(1)
        pdf.set_font("Helvetica", "B", 9)
        pdf.set_fill_color(242)
        pdf.cell(total, 6, _t(f"{category or 'Other'}  ({len({r[0] for r in rows})} items)"),
                 fill=True, new_x="LMARGIN", new_y="NEXT")
        pdf.set_font("Helvetica", "", 8)
        prev = None
        for r in rows:
            for i, (c, v) in enumerate(zip(d.columns, r)):
                # An item on several lines (warehouses differ): description once.
                s = "" if i == 1 and prev is not None and prev[0] == r[0] else _fit(pdf, _t(cell_text(c, v)), c.width - 1)
                pdf.cell(c.width, row_h, s, align=c.align)
            pdf.ln(row_h)
            prev = r
    if d.note:
        pdf.ln(2)
        pdf.set_font("Helvetica", "I", 7.5)
        pdf.set_text_color(90)
        pdf.multi_cell(total, 4, _t(d.note))
        pdf.set_text_color(0)
    return bytes(pdf.output())


def _fit(pdf: FPDF, s: str, width: float) -> str:
    """Cut a too-long text (a long description) to its column, with '...'."""
    if pdf.get_string_width(s) <= width:
        return s
    while s and pdf.get_string_width(s + "...") > width:
        s = s[:-1]
    return s.rstrip() + "..."


def render_xlsx(d: PrintDoc) -> bytes:
    """The same rows as an Excel sheet: the title lines on top, then one
    table (Category first) with real numbers and dates, so it sorts and
    filters."""
    from io import BytesIO

    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill
    from openpyxl.utils import get_column_letter

    wb = Workbook()
    ws = wb.active
    ws.title = d.kind[:31]
    ws.append([d.company])
    ws.append([f"{d.kind}: {d.title}"])
    ws["A2"].font = Font(bold=True, size=14)
    for line in d.meta + [d.printed]:
        ws.append([line])
    ws.append([])
    ws.append(["Category"] + [c.title for c in d.columns])
    head = ws.max_row
    for cell in ws[head]:
        cell.font = Font(bold=True)
        cell.fill = PatternFill("solid", fgColor="E6E6E6")
    for category, rows in d.groups:
        for r in rows:
            out = [category or "Other"]
            for c, v in zip(d.columns, r):
                if c.kind == "date" and v:
                    out.append(date.fromisoformat(str(v)[:10]))
                elif c.kind in ("price", "qty") and v not in (None, ""):
                    out.append(float(v))
                else:
                    out.append(v)
            ws.append(out)
            n = ws.max_row
            for i, c in enumerate(d.columns, start=2):
                if c.kind == "price":
                    ws.cell(n, i).number_format = "0.00###"
                elif c.kind == "date":
                    ws.cell(n, i).number_format = "DD/MM/YYYY"
    last = ws.max_row
    if d.note:
        ws.append([])
        ws.append([d.note])
    widths = [22] + [max(10, round(c.width / 2.2)) for c in d.columns]
    for i, w in enumerate(widths, start=1):
        ws.column_dimensions[get_column_letter(i)].width = w
    ws.freeze_panes = ws.cell(head + 1, 1)
    ws.auto_filter.ref = f"A{head}:{get_column_letter(len(widths))}{last}"
    buf = BytesIO()
    wb.save(buf)
    return buf.getvalue()


# ---------------------------------------------------------------------------
# Data
# ---------------------------------------------------------------------------

def company_name(db: Session) -> str:
    try:
        n = db.execute(text("SELECT TOP 1 LTRIM(RTRIM(Name)) FROM dbo.Entities")).scalar()
        return (n or "").strip()
    except Exception:  # noqa: BLE001 — a missing name never stops a print
        return ""


def _printed(username: str, now: Optional[datetime] = None) -> str:
    now = now or datetime.now()
    return f"Printed {now:%d/%m/%Y %H:%M} by {username}"


def _pack(unit: float, pack_size: float) -> float:
    return price5(unit * (pack_size if pack_size and pack_size > 0 else 1))


def price_list_doc(view: dict, groups: Iterable[str], company: str, printed: str,
                   on: Optional[date] = None) -> PrintDoc:
    """`view` = price_enquiry.price_list_view(). Pure (tested)."""
    want = {g for g in groups if g}
    by_group: Dict[str, List[list]] = {}
    for it in sorted(view["items"], key=lambda i: ((i.get("item_group") or "").lower(), i["code"])):
        if want and it.get("item_group") not in want:
            continue
        priced = [p for p in (it.get("whse_prices") or []) if (p.get("incl") or 0) > 0]
        ps = it["pack_size"]
        for codes, p, differs in merge_warehouses(priced):
            by_group.setdefault(it.get("item_group") or "", []).append([
                it["code"], it["description"], whse_label(codes) + (" (differs)" if differs else ""), ps,
                p["excl"], p["incl"], _pack(p["excl"], ps), _pack(p["incl"], ps),
            ])
    cols = [Column("Code", 20), Column("Description", 94), Column("Whse", 35), Column("Pack Size", 16, "qty"),
            Column("Unit Price (Excl)", 27, "price"), Column("Unit Price (Incl)", 27, "price"),
            Column("Pack Price (Excl)", 27, "price"), Column("Pack Price (Incl)", 27, "price")]
    meta = [f"Prices as in Evolution on {(on or date.today()):%d/%m/%Y}"
            + (f"  -  categories: {', '.join(sorted(want))}" if want else ""),
            f"{view.get('customers', 0)} customers on this list"]
    if view.get("description") and view["description"] != view["name"]:
        meta.insert(0, view["description"])
    return PrintDoc(company=company, kind="Price list", title=view["name"], meta=meta, printed=printed,
                    columns=cols, groups=sorted(by_group.items(), key=lambda g: g[0].lower()),
                    note="Scheduled price changes that are not in Evolution yet are not shown. "
                         "\"(differs)\": the warehouses have different prices.")


def deal_doc(contract: dict, on: date, company: str, printed: str) -> PrintDoc:
    """`contract` = deals.contract_detail(). Deals running on or after `on`. Pure (tested)."""
    by_group: Dict[str, List[list]] = {}
    lines = [l for l in contract["deal_lines"] if l.get("price") is not None and (l.get("exp") or "") >= on.isoformat()]
    lines.sort(key=lambda l: ((l.get("item_group") or "").lower(), l["stock_code"], l.get("eff") or ""))
    for l in lines:
        incl, excl = dl.incl_excl(l["price"], l.get("mode") or "I", l.get("tax_rate") or 0)
        ps = l.get("pack_size") or 1
        by_group.setdefault(l.get("item_group") or "", []).append([
            l["stock_code"], l.get("description") or "", ps,
            excl, incl, _pack(excl, ps), _pack(incl, ps), l.get("eff"), l.get("exp"),
        ])
    who = "Group" if contract.get("target_type") == "GROUP" else "Customer"
    meta = [f"{who}: {contract.get('target_code', '')}  {contract.get('target_name', '')}".rstrip(),
            f"Deals running on or after {on:%d/%m/%Y}"
            + (f"  -  price list {contract['price_list']}" if contract.get("price_list") else "")]
    if contract.get("on_hold"):
        meta.append("CONTRACT ON HOLD: Evolution and the app give none of these deals while it is on hold.")
    cols = [Column("Code", 18), Column("Description", 83), Column("Pack Size", 16, "qty"),
            Column("Deal Unit (Excl)", 26, "price"), Column("Deal Unit (Incl)", 26, "price"),
            Column("Deal Pack (Excl)", 26, "price"), Column("Deal Pack (Incl)", 26, "price"),
            Column("From", 26, "date"), Column("To", 26, "date")]
    return PrintDoc(company=company, kind="Deals", title=contract.get("name") or f"Contract #{contract['id']}",
                    meta=meta, printed=printed, columns=cols,
                    groups=sorted(by_group.items(), key=lambda g: g[0].lower()),
                    note="A deal typed excl VAT is shown incl as the app charges it: excl plus VAT, rounded down "
                         "to 5 decimals (and the other way round).")


def _dmy(iso: Optional[str]) -> str:
    return f"{iso[8:10]}/{iso[5:7]}/{iso[0:4]}" if iso and len(iso) >= 10 else ""


def pdf_response(name: str, data: bytes):
    """Inline PDF (opens in the browser to print), as Order Import's."""
    from urllib.parse import quote

    from fastapi import Response
    ascii_name = name.encode("ascii", "replace").decode().replace("?", "_").replace('"', "")
    return Response(content=data, media_type="application/pdf", headers={
        "Content-Disposition": f"inline; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name)}",
        "Cache-Control": "private, no-store"})


XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def file_response(name: str, data: bytes, fmt: str):
    """PDF inline (opens to print); Excel as a download."""
    if fmt != "xlsx":
        return pdf_response(name + ".pdf", data)
    from urllib.parse import quote

    from fastapi import Response
    name += ".xlsx"
    ascii_name = name.encode("ascii", "replace").decode().replace("?", "_").replace('"', "")
    return Response(content=data, media_type=XLSX_TYPE, headers={
        "Content-Disposition": f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name)}",
        "Cache-Control": "private, no-store"})


def _out(d: PrintDoc, fmt: str) -> bytes:
    return render_xlsx(d) if fmt == "xlsx" else render(d)


def price_list_file(db: Session, list_id: int, groups: Iterable[str], username: str, fmt: str) -> Tuple[str, bytes]:
    """(file name without extension, bytes) for fmt "pdf" / "xlsx"."""
    view = pe.price_list_view(db, list_id)
    d = price_list_doc(view, groups, company_name(db), _printed(username))
    return f"Price list {view['name']}", _out(d, fmt)


def deal_file(db: Session, contract_id: int, on: Optional[date], username: str, fmt: str) -> Tuple[str, bytes]:
    c = dl.contract_detail(db, contract_id)
    d = deal_doc(c, on or date.today(), company_name(db), _printed(username))
    return f"Deals {d.title}", _out(d, fmt)
