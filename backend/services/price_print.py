"""Printable A4 price list and deal contract (2026-12-12, Phase 2b).

A PDF made here (fpdf2, the same as the Shoprite order PDF), opened in the
browser to print or save. On every page: the company, the title (price list
or contract), the dates, printed on / by, and the column headings. Items are
grouped by category (item group), then code.

  * Price list: every item with a price above 0 in 01.HOF_MAK / 01.HOF_POL,
    unit and pack price on the side asked for (incl or excl, as on screen).
    Warehouses with the same price = one line ("MAK + POL"); different
    prices = a line per warehouse, marked "differs".
  * Deal contract: its deals running on or after a date (today by default),
    each deal's price on the side asked for, worked out exactly as the price
    lookup does (services/deals.incl_excl).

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
    width: float
    align: str = "L"


@dataclass
class PrintDoc:
    company: str
    kind: str                   # "Price list" / "Deals"
    title: str
    meta: List[str]             # lines under the title (customer, dates, ...)
    printed: str                # "Printed 12/12/2026 14:30 by Albert"
    columns: List[Column]
    groups: List[Tuple[str, List[List[str]]]] = field(default_factory=list)   # (category, rows)
    note: str = ""              # under the last row


class _Doc(FPDF):
    def __init__(self, d: PrintDoc):
        super().__init__(orientation="P", unit="mm", format="A4")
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
        for r in rows:
            for c, v in zip(d.columns, r):
                pdf.cell(c.width, row_h, _t(v), align=c.align)
            pdf.ln(row_h)
    if d.note:
        pdf.ln(2)
        pdf.set_font("Helvetica", "I", 7.5)
        pdf.set_text_color(90)
        pdf.multi_cell(total, 4, _t(d.note))
        pdf.set_text_color(0)
    return bytes(pdf.output())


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


def _side(vat: str) -> str:
    return "excl" if vat == "E" else "incl"


def _pack(unit: float, pack_size: float) -> float:
    return price5(unit * (pack_size if pack_size and pack_size > 0 else 1))


def price_list_doc(view: dict, vat: str, groups: Iterable[str], company: str, printed: str,
                   on: Optional[date] = None) -> PrintDoc:
    """`view` = price_enquiry.price_list_view(). Pure (tested)."""
    want = {g for g in groups if g}
    side = _side(vat)
    key = "excl" if vat == "E" else "incl"
    by_group: Dict[str, List[List[str]]] = {}
    for it in sorted(view["items"], key=lambda i: ((i.get("item_group") or "").lower(), i["code"])):
        if want and it.get("item_group") not in want:
            continue
        priced = [p for p in (it.get("whse_prices") or []) if (p.get("incl") or 0) > 0]
        for n, (codes, p, differs) in enumerate(merge_warehouses(priced)):
            unit = p[key]
            by_group.setdefault(it.get("item_group") or "", []).append([
                it["code"], it["description"] if n == 0 else "", f"{it['pack_size']:g}",
                whse_label(codes) + (" (differs)" if differs else ""),
                fmt_price(unit), fmt_price(_pack(unit, it["pack_size"])),
            ])
    cols = [Column("Code", 18), Column("Description", 78), Column("Pack", 12, "R"), Column("Whse", 26),
            Column(f"Unit ({side})", 26, "R"), Column(f"Pack ({side})", 26, "R")]
    meta = [f"Prices {side} VAT, as in Evolution on {(on or date.today()):%d/%m/%Y}"
            + (f"  -  categories: {', '.join(sorted(want))}" if want else ""),
            f"{view.get('customers', 0)} customers on this list"]
    if view.get("description") and view["description"] != view["name"]:
        meta.insert(0, view["description"])
    return PrintDoc(company=company, kind="Price list", title=view["name"], meta=meta, printed=printed,
                    columns=cols, groups=sorted(by_group.items(), key=lambda g: g[0].lower()),
                    note="Scheduled price changes that are not in Evolution yet are not shown. "
                         "\"(differs)\": the warehouses have different prices.")


def deal_doc(contract: dict, vat: str, on: date, company: str, printed: str) -> PrintDoc:
    """`contract` = deals.contract_detail(). Deals running on or after `on`. Pure (tested)."""
    side = _side(vat)
    by_group: Dict[str, List[List[str]]] = {}
    lines = [l for l in contract["deal_lines"] if l.get("price") is not None and (l.get("exp") or "") >= on.isoformat()]
    lines.sort(key=lambda l: ((l.get("item_group") or "").lower(), l["stock_code"], l.get("eff") or ""))
    for l in lines:
        incl, excl = dl.incl_excl(l["price"], l.get("mode") or "I", l.get("tax_rate") or 0)
        unit = excl if vat == "E" else incl
        by_group.setdefault(l.get("item_group") or "", []).append([
            l["stock_code"], l.get("description") or "", f"{(l.get('pack_size') or 1):g}",
            _dmy(l.get("eff")), _dmy(l.get("exp")), fmt_price(unit), fmt_price(_pack(unit, l.get("pack_size") or 1)),
        ])
    who = "Group" if contract.get("target_type") == "GROUP" else "Customer"
    meta = [f"{who}: {contract.get('target_code', '')}  {contract.get('target_name', '')}".rstrip(),
            f"Deals running on or after {on:%d/%m/%Y}  -  prices {side} VAT"
            + (f"  -  price list {contract['price_list']}" if contract.get("price_list") else "")]
    if contract.get("on_hold"):
        meta.append("CONTRACT ON HOLD: Evolution and the app give none of these deals while it is on hold.")
    cols = [Column("Code", 16), Column("Description", 66), Column("Pack", 11, "R"), Column("From", 19),
            Column("To", 19), Column(f"Unit ({side})", 26, "R"), Column(f"Pack ({side})", 29, "R")]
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


def price_list_pdf(db: Session, list_id: int, vat: str, groups: Iterable[str], username: str) -> Tuple[str, bytes]:
    view = pe.price_list_view(db, list_id)
    d = price_list_doc(view, vat, groups, company_name(db), _printed(username))
    return f"Price list {view['name']}.pdf", render(d)


def deal_pdf(db: Session, contract_id: int, vat: str, on: Optional[date], username: str) -> Tuple[str, bytes]:
    c = dl.contract_detail(db, contract_id)
    d = deal_doc(c, vat, on or date.today(), company_name(db), _printed(username))
    return f"Deals {d.title}.pdf", render(d)
