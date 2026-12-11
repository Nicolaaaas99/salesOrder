"""Shoprite GS1 order JSON -> the Order Import's ParsedOrder.

The EDI is just another SOURCE of orders: each Shoprite order is turned into
a ParsedOrder exactly as a PDF parser would (services/order_import/parsers.py)
and then goes through the same validate_import, review and create steps.
Nothing here checks prices, items or stores; it only READS the order.

Shoprite's figures (guide v9.5, checked on the real QA file 2026-12-09):
  * requestedQuantity is in PACKS; the pack (case) size is the item's
    descriptive size ("12" for maas 2 L, our crate of 12 too).
  * monetaryAmountExcludingTaxes / IncludingTaxes = price PER PACK;
    netAmount = line total excl; netPrice = line total incl.
  * VAT is per line (15 %, or 0 % on maas / milk).
So, like the Pick n Pay parser: units = packs x pack size, and the unit prices
are the line totals / units (4 decimals; validation floors the incl).

Item keys (user's decision 2026-12-09): Shoprite's SUPPLIER_ASSIGNED_ITEMID is
mostly empty and SHARED across flavours (24561 = all four Hyjo 2 L), so EDI
lines leave supplier_code blank and key on Shoprite's article number
(BUYER_ASSIGNED_ITEMID) in item_code; mappings are saved per corporate group.

The JSON comes from .NET XmlSerializer ("orderField", "valueField", ...).
normalize() maps it (and plain GS1 names) to lower-camel names without the
"Field" suffix. Helpers ported from the prototype's flatten.py.
"""
from __future__ import annotations

from datetime import date
from typing import Dict, List, Optional

from services.order_import.parsers import ParsedLine, ParsedOrder

FORMAT_NAME = "SHOPRITE_EDI"
# The Evolution corporate group (Client.ulARCorpGroup) every Shoprite,
# Checkers and Usave store is in.
RETAILER = "Checkers"

# Limpopo Dairies' depots (vendor sub-ranges): seller BUYER_ASSIGNED_DEPOT_ID.
CHANNELS = {"9515875": "DIRECT", "9515876": "DC"}
# 220 = normal, 258 = allocation (guide v9.5). Anything else is not known.
ORDER_TYPES = {"220": "Normal", "258": "Allocation"}

CSV_COLUMNS = [
    "order_number", "order_header_id", "order_type", "order_date", "delivery_date",
    "supplier_account", "depot", "channel", "buyer_gln", "buyer_branch", "buyer_name",
    "ship_to_gln", "ship_to_branch", "ship_to_name",
    "line_number", "gtin", "buyer_item_id", "supplier_item_id", "description", "size", "uom", "qty",
    "unit_price_excl_vat", "unit_price_incl_vat", "line_total_excl_vat", "line_total_incl_vat",
    "currency",
]


# ---------------------------------------------------------------------------
# JSON helpers (from the prototype's flatten.py)
# ---------------------------------------------------------------------------

def normalize(obj):
    """Recursively rename keys: drop a trailing 'Field' and lower-case the first letter."""
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if k.endswith("Field") and len(k) > 5:
                k = k[:-5]
            k = k[:1].lower() + k[1:]
            out[k] = normalize(v)
        return out
    if isinstance(obj, list):
        return [normalize(v) for v in obj]
    return obj


def _g(obj, *path, default=""):
    """Safe nested get: dict keys and list indexes; default on any None/missing."""
    for p in path:
        if obj is None:
            return default
        try:
            obj = obj[p]
        except (KeyError, IndexError, TypeError):
            return default
    return default if obj is None else obj


def _v(x, default=""):
    """A GS1 value may be a plain scalar or an object like {"value": ..., "currencyCode": ...}."""
    if isinstance(x, dict):
        x = x.get("value", x.get("#text", default))
    return default if x is None else x


def _as_list(x):
    if x is None or x == "":
        return []
    return x if isinstance(x, list) else [x]


def _typed(items, type_key, type_code):
    for a in _as_list(items):
        if isinstance(a, dict) and a.get(type_key) == type_code:
            return _v(a)
    return ""


def _party_id(party, type_code):
    return _typed(_g(party, "additionalPartyIdentification", default=None),
                  "additionalPartyIdentificationTypeCode", type_code)


def _avp(line, name):
    avp = _g(line, "avpList", default=None)
    if isinstance(avp, dict):  # XML-style wrapper
        avp = avp.get("eComStringAttributeValuePairList")
    return _typed(avp, "attributeName", name)


def _date(s) -> str:
    s = str(_v(s) or "")
    return "" if s.startswith("0001-01-01") else s[:10]


def _to_date(s) -> Optional[date]:
    d = _date(s)
    try:
        return date.fromisoformat(d) if d else None
    except ValueError:
        return None


def _num(x) -> Optional[float]:
    x = _v(x, None)
    if x is None or x == "":
        return None
    try:
        return float(x)
    except (TypeError, ValueError):
        return None


def _str(x) -> str:
    return str(_v(x) or "").strip()


# ---------------------------------------------------------------------------
# Orders in a message
# ---------------------------------------------------------------------------

_ORDER_KEYS = ("orderField", "order", "Order")


def orders_in(message: Optional[dict]) -> List[dict]:
    """Each order of a GET api/VendorOrder message, AS RECEIVED (not
    normalized), so it can be stored exactly as Shoprite sent it."""
    if not isinstance(message, dict):
        return []
    for k in _ORDER_KEYS:
        if message.get(k):
            return [o for o in _as_list(message[k]) if isinstance(o, dict)]
    return []


def _orders(doc) -> List[dict]:
    return _as_list(normalize(doc or {}).get("order"))


def order_numbers(doc: dict) -> List[str]:
    return [str(_v(_g(o, "orderIdentification", "entityIdentification"))) for o in _orders(doc)]


def order_number(order: dict) -> str:
    return _str(_g(normalize(order), "orderIdentification", "entityIdentification"))


def ean13(gtin: str) -> str:
    """GTINs are 14 digits; a 13-digit EAN is the GTIN without its leading 0."""
    g = (gtin or "").strip()
    return g[1:] if len(g) == 14 and g.startswith("0") else g


STORE_CODE_WIDTH = 5


def store_code(raw) -> str:
    """Shoprite sends the branch number as it is ("1030", "G717"); our
    Client.ucARStoreCode holds it padded to 5 characters with leading zeros
    ("01030", "0G717"), the way Shoprite's remittances print it. Checked on
    the 40 QA orders 2026-12-09: unpadded, 1030 / 2264 / 5238 / 7086 hit old
    non-corporate accounts and G717 nothing; padded, every store matches its
    Checkers account."""
    code = str(raw or "").strip()
    return code.zfill(STORE_CODE_WIDTH) if code else ""


def _ship_to(detail) -> tuple:
    st = _g(detail, "orderLogisticalInformation", "shipTo", default=None)
    return (store_code(_party_id(st, "BUYER_ASSIGNED_BRANCH_NUMBER")),
            str(_party_id(st, "BUYER_ASSIGNED_BRANCH_DESCRIPTION") or "").strip())


def _delivery(detail) -> Optional[date]:
    return _to_date(_g(detail, "orderLogisticalInformation", "orderLogisticalDateInformation",
                       "requestedDeliveryDateTime", "date"))


# ---------------------------------------------------------------------------
# One order -> ParsedOrder
# ---------------------------------------------------------------------------

def to_parsed_order(order_json: dict, supplier_id: str = "") -> ParsedOrder:
    """One Shoprite order (raw JSON as received) as a ParsedOrder.

    `supplier_id` is ours (441501): an order for another supplier is flagged."""
    o = normalize(order_json or {})
    seller = _g(o, "seller", default=None)
    buyer = _g(o, "buyer", default=None)

    order = ParsedOrder(
        format_name=FORMAT_NAME,
        retailer=RETAILER,
        order_no=_str(_g(o, "orderIdentification", "entityIdentification")),
        order_date=_to_date(_g(o, "creationDateTime")),
    )
    warnings: List[str] = []

    ship_tos: Dict[str, str] = {}
    deliveries: List[date] = []
    lines: List[ParsedLine] = []
    for li in _as_list(_g(o, "orderLineItem", default=None)):
        details = _as_list(_g(li, "orderLineItemDetail", default=None))
        for d in details:
            code, name = _ship_to(d)
            if code:
                ship_tos.setdefault(code, name)
            dd = _delivery(d)
            if dd:
                deliveries.append(dd)
        lines.append(_line(len(lines) + 1, li))
    order.lines = lines

    if ship_tos:
        order.store_code, order.store_name = next(iter(ship_tos.items()))
    else:
        # No ship-to on the lines: the buyer is the store.
        order.store_code = store_code(_party_id(buyer, "BUYER_ASSIGNED_IDENTIFIER_FOR_A_PARTY"))
        order.store_name = str(_party_id(buyer, "BUYER_ASSIGNED_DESCRIPTION_FOR_A_PARTY") or "").strip()
    if deliveries:
        order.delivery_from, order.delivery_to = min(deliveries), max(deliveries)

    # Totals: Shoprite's header totals when it sends them (it doesn't on QA:
    # they're null), otherwise the sums of the lines. The quantity is in
    # units, like every other layout.
    order.total_qty = round(sum(l.qty for l in lines), 4)
    hdr_excl = _num(_g(o, "totalMonetaryAmountExcludingTaxes", default=None))
    hdr_incl = _num(_g(o, "totalMonetaryAmountIncludingTaxes", default=None))
    hdr_vat = _num(_g(o, "totalTaxAmount", default=None))
    order.total_excl = round(hdr_excl if hdr_excl is not None else sum(l.line_excl for l in lines), 2)
    order.total_incl = round(hdr_incl if hdr_incl is not None else sum(l.line_incl for l in lines), 2)
    order.total_vat = round(hdr_vat if hdr_vat is not None else order.total_incl - order.total_excl, 2)

    # -- things the import can't take as they are (blocking DOCUMENT issues) --
    if len(ship_tos) > 1:
        warnings.append(
            "This order is for more than one store ("
            + ", ".join(f"{c} {n}".strip() for c, n in ship_tos.items())
            + "). Capture it manually."
        )
    if not order.store_code:
        warnings.append("No store (ship-to branch number) on the order.")
    if not lines:
        warnings.append("The order has no lines.")
    if not order.order_no:
        warnings.append("No order number on the order.")
    otype = _str(_g(o, "orderTypeCode"))
    if otype and otype not in ORDER_TYPES:
        warnings.append(f"Unknown Shoprite order type {otype}. Check it with Shoprite before capturing.")
    action = _g(o, "documentActionCode", default=None)
    if action not in (None, "", 0, "0", "ADD"):
        warnings.append(
            f"Shoprite marks this order with action code {action} (not a new order: it may be "
            "an amendment or a cancellation). Capture it manually."
        )
    acct = str(_party_id(seller, "BUYER_ASSIGNED_ACCOUNTING_SUPPLIER_ID") or "").strip()
    if supplier_id and acct and acct != supplier_id:
        warnings.append(f"This order is for Shoprite supplier {acct}, not ours ({supplier_id}).")
    order.warnings = warnings
    return order


def _line(line_no: int, li: dict) -> ParsedLine:
    item = _g(li, "transactionalTradeItem", default={})
    ids = _g(item, "additionalTradeItemIdentification", default=None)
    out = ParsedLine(
        line_no=line_no,
        # Shoprite's supplier code is unreliable (see the module docstring):
        # the line is keyed on their article number only.
        supplier_code="",
        item_code=str(_typed(ids, "additionalTradeItemIdentificationTypeCode",
                             "BUYER_ASSIGNED_ITEMID") or "").strip(),
        barcode=ean13(str(_v(_g(item, "gtin")) or "")),
        description=" ".join(str(_v(_g(item, "tradeItemDescription")) or "").split()),
        vat_known=True,
    )
    packs = _num(_g(li, "requestedQuantity", default=None)) or 0.0
    size_raw = _v(_g(_as_list(_g(item, "size", default=None))[:1] or [{}], 0, "descriptiveSize"))
    try:
        size = float(size_raw)
    except (TypeError, ValueError):
        size = 0.0
    line_excl = _num(_g(li, "netAmount", default=None)) or 0.0
    line_incl = _num(_g(li, "netPrice", default=None)) or 0.0
    pack_excl = _num(_g(li, "monetaryAmountExcludingTaxes", default=None))

    units = round(packs * size, 4) if size > 0 else 0.0
    out.qty = units
    if size > 0 and abs(size - 1) > 1e-9:
        out.pack_size, out.pack_qty = size, packs
    out.line_excl = round(line_excl, 2)
    out.line_incl = round(line_incl, 2)
    out.line_vat = round(line_incl - line_excl, 2)
    out.vat_rate = round((line_incl - line_excl) / line_excl * 100, 1) if line_excl else 0.0
    if units:
        out.unit_excl = round(line_excl / units, 4)
        out.unit_incl = round(line_incl / units, 4)

    uom = str(_avp(li, "BUYER_ASSIGNED_UNITOFMEASURE") or "").strip().upper()
    if size <= 0:
        out.parse_warning = f"The pack size ({size_raw!r}) can't be read on this line."
    elif packs <= 0:
        out.parse_warning = "The quantity is zero on this line."
    elif line_excl == 0 and line_incl == 0:
        out.parse_warning = (
            "This line is free stock (no price) on the order. Capture this order manually."
        )
    elif uom == "KG":
        out.parse_warning = "This line is ordered by weight (KG). Capture this order manually."
    elif pack_excl is not None and abs(packs * pack_excl - line_excl) > max(0.05, abs(line_excl) * 0.001):
        out.parse_warning = (
            f"Packs x price per pack ({packs:g} x R{pack_excl:,.2f}) doesn't equal the line "
            f"total R{line_excl:,.2f} on the order."
        )
    return out


# ---------------------------------------------------------------------------
# Inbox summary + flat rows (tests / CSV checks)
# ---------------------------------------------------------------------------

def order_summary(order_json: dict, parsed: Optional[ParsedOrder] = None) -> dict:
    """What the inbox shows for an order (header facts not on ParsedOrder)."""
    o = normalize(order_json or {})
    p = parsed or to_parsed_order(order_json)
    seller = _g(o, "seller", default=None)
    depot = str(_party_id(seller, "BUYER_ASSIGNED_DEPOT_ID") or "").strip()
    otype = _str(_g(o, "orderTypeCode"))
    return {
        "order_number": p.order_no,
        "order_header_id": str(_party_id(_g(o, "orderIdentification", "contentOwner", default=None),
                                         "BUYER_ASSIGNED_ORDER_HEADERID") or "").strip(),
        "depot": depot,
        "channel": CHANNELS.get(depot, ""),
        "order_type": f"{otype} {ORDER_TYPES.get(otype, '')}".strip(),
        "store_code": p.store_code,
        "store_name": p.store_name,
        "order_date": p.order_date,
        "delivery_date": p.delivery_from,
        "lines": len(p.lines),
        "total_incl": p.total_incl,
    }


def flatten_orders(doc: dict) -> List[dict]:
    """One row per order line (the prototype's CSV layout)."""
    rows = []
    for o in _orders(doc):
        oid = _g(o, "orderIdentification", default={})
        buyer = _g(o, "buyer", default=None)
        seller = _g(o, "seller", default=None)
        depot = str(_party_id(seller, "BUYER_ASSIGNED_DEPOT_ID"))
        header = {
            "order_number": _v(_g(oid, "entityIdentification")),
            "order_header_id": _party_id(_g(oid, "contentOwner", default=None),
                                         "BUYER_ASSIGNED_ORDER_HEADERID"),
            "order_type": f"{_v(_g(o, 'orderTypeCode'))} {_g(o, 'orderTypeCode', 'codeListVersion')}".strip(),
            "order_date": _date(_g(o, "creationDateTime")),
            "supplier_account": _party_id(seller, "BUYER_ASSIGNED_ACCOUNTING_SUPPLIER_ID"),
            "depot": depot,
            "channel": CHANNELS.get(depot, ""),
            "buyer_gln": _v(_g(buyer, "gln")),
            "buyer_branch": _party_id(buyer, "BUYER_ASSIGNED_IDENTIFIER_FOR_A_PARTY"),
            "buyer_name": _party_id(buyer, "BUYER_ASSIGNED_DESCRIPTION_FOR_A_PARTY"),
        }
        for li in _as_list(_g(o, "orderLineItem", default=None)):
            item = _g(li, "transactionalTradeItem", default={})
            ids = _g(item, "additionalTradeItemIdentification", default=None)
            line = dict(
                header,
                line_number=_v(_g(li, "lineItemNumber")),
                gtin=_v(_g(item, "gtin")),
                buyer_item_id=_typed(ids, "additionalTradeItemIdentificationTypeCode",
                                     "BUYER_ASSIGNED_ITEMID"),
                supplier_item_id=_typed(ids, "additionalTradeItemIdentificationTypeCode",
                                        "SUPPLIER_ASSIGNED_ITEMID"),
                description=_v(_g(item, "tradeItemDescription")),
                size=_v(_g(_as_list(_g(item, "size", default=None))[:1] or [{}], 0, "descriptiveSize")),
                uom=_avp(li, "BUYER_ASSIGNED_UNITOFMEASURE"),
                qty=_v(_g(li, "requestedQuantity")),
                unit_price_excl_vat=_v(_g(li, "monetaryAmountExcludingTaxes")),
                unit_price_incl_vat=_v(_g(li, "monetaryAmountIncludingTaxes")),
                line_total_excl_vat=_v(_g(li, "netAmount")),
                line_total_incl_vat=_v(_g(li, "netPrice")),
                currency=_g(li, "netAmount", "currencyCode"),
            )
            details = _as_list(_g(li, "orderLineItemDetail", default=None)) or [{}]
            for d in details:
                logi = _g(d, "orderLogisticalInformation", default={})
                ship_to = _g(logi, "shipTo", default=None)
                row = dict(
                    line,
                    delivery_date=_date(_g(logi, "orderLogisticalDateInformation",
                                           "requestedDeliveryDateTime", "date")),
                    ship_to_gln=_v(_g(ship_to, "gln")),
                    ship_to_branch=_party_id(ship_to, "BUYER_ASSIGNED_BRANCH_NUMBER"),
                    ship_to_name=_party_id(ship_to, "BUYER_ASSIGNED_BRANCH_DESCRIPTION"),
                )
                if len(details) > 1:
                    row["qty"] = _v(_g(d, "requestedQuantity"))
                rows.append({c: row.get(c, "") for c in CSV_COLUMNS})
    return rows
