"""Order Import storage: the uploaded PO PDFs and orders submitted for review.

Tables (soassistant_setup.sql):
  _tb_SOImportDocument  one row per distinct PDF (deduplicated by SHA-256)
  _tb_SOImportReview    an import an agent handed to a supervisor because a
                        line's PO price is too far from ours

Every query runs on a button click (upload / submit / open / approve /
reject) and is keyed by id, or lists one status page — nothing on a timer.
"""
from __future__ import annotations

import hashlib
import json
import re
import secrets
import threading
import time
from typing import List, Optional

from sqlalchemy import text
from sqlalchemy.orm import Session

from services.order_import.models import (
    ImportReviewDetail,
    ImportReviewSummary,
    ImportValidation,
)
from services.order_import.parsers import ParsedOrder

DOC_TABLE = "[SOAssistant].dbo._tb_SOImportDocument"
REVIEW_TABLE = "[SOAssistant].dbo._tb_SOImportReview"


# ---------------------------------------------------------------------------
# Documents
# ---------------------------------------------------------------------------

def save_document(
    db: Session, data: bytes, file_name: str, username: str, po_number: str = ""
) -> int:
    """Store the PDF (once — the same file uploaded again returns its id)."""
    sha = hashlib.sha256(data).hexdigest()
    row = db.execute(
        text(f"SELECT idDocument FROM {DOC_TABLE} WHERE cSha256 = :sha"),
        {"sha": sha},
    ).first()
    if row:
        return int(row[0])
    row = db.execute(
        text(
            f"""
            INSERT INTO {DOC_TABLE}
                (cSha256, cFileName, iSizeBytes, bData, cUploadedBy, cPONumber)
            OUTPUT INSERTED.idDocument
            VALUES (:sha, :name, :size, :data, :user, :po)
            """
        ),
        {
            "sha": sha,
            "name": (file_name or "order.pdf")[:260],
            "size": len(data),
            "data": data,
            "user": (username or "")[:50],
            "po": (po_number or "")[:50] or None,
        },
    ).first()
    db.commit()
    return int(row[0])


def get_document(db: Session, doc_id: int, with_data: bool = True) -> Optional[dict]:
    cols = "cFileName, cCustomerAccount, cPONumber, cOrderNum"
    row = db.execute(
        text(
            f"SELECT {cols}{', bData' if with_data else ''} "
            f"FROM {DOC_TABLE} WHERE idDocument = :id"
        ),
        {"id": doc_id},
    ).mappings().first()
    return dict(row) if row else None


_BAD_FILENAME_CHARS = re.compile(r'[\\/:*?"<>|\x00-\x1f]+')


def _clean(part: Optional[str]) -> str:
    return " ".join(_BAD_FILENAME_CHARS.sub(" ", part or "").split())


def document_display_name(doc: dict) -> str:
    """The name the PDF opens / saves under: customer account, the customer's
    PO number and our sales order number, e.g.
    "ACC001 - PO 4500123 - SO0012345.pdf". Built when opened (not stored), so
    it picks up the customer / order once they are linked, and older
    documents get it too. Parts not known yet are left out; with none known
    it falls back to the file name as uploaded (kept in cFileName)."""
    ext = _document_ext(doc)
    parts = [
        _clean(doc.get("cCustomerAccount")),
        f"PO {_clean(doc.get('cPONumber'))}" if _clean(doc.get("cPONumber")) else "",
        _clean(doc.get("cOrderNum")),
    ]
    name = " - ".join(p for p in parts if p)
    if not name:
        original = _clean(doc.get("cFileName"))
        name = original[: -len(ext)] if original.lower().endswith(ext) else original
    return f"{(name or 'order')[:150]}{ext}"


def _document_ext(doc: dict) -> str:
    """.json for a Shoprite EDI order (its JSON as sent), else .pdf."""
    return ".json" if str(doc.get("cFileName") or "").lower().endswith(".json") else ".pdf"


def document_media_type(doc: dict) -> str:
    return "application/json" if _document_ext(doc) == ".json" else "application/pdf"


# Short-lived links for opening a PDF in a browser tab. The tab can't send
# the Authorization header, and opening the PDF as a blob: URL names it after
# a random id (tab title and "Save as"). So the app asks for a link (with the
# header) and opens /api/order-import/files/<ticket>/<name>.pdf instead.
# Memory only, like the login sessions; reusable until it expires because
# the browser's PDF viewer may fetch again to save or print.
DOCUMENT_LINK_SECONDS = 10 * 60
_doc_links: dict[str, tuple[int, float]] = {}
_doc_links_lock = threading.Lock()


def issue_document_link(doc_id: int) -> str:
    now = time.time()
    ticket = secrets.token_urlsafe(24)
    with _doc_links_lock:
        for t, (_, exp) in list(_doc_links.items()):
            if exp < now:
                del _doc_links[t]
        _doc_links[ticket] = (doc_id, now + DOCUMENT_LINK_SECONDS)
    return ticket


def document_for_link(ticket: str) -> Optional[int]:
    with _doc_links_lock:
        entry = _doc_links.get(ticket)
    if not entry or entry[1] < time.time():
        return None
    return entry[0]


def document_for_order(db: Session, order_num: str) -> Optional[int]:
    """The imported PDF an order was created from, or None.

    The document row carries the last order created from it; a review that
    was approved carries its order too (covers a PDF re-used for a later
    order). Keyed lookups (IX_SOImportDocument_Order / IX_SOImportReview_Order),
    run once when an order is opened. Never fails the caller: a missing
    table (not deployed yet) just means "no document".
    """
    if not order_num:
        return None
    try:
        row = db.execute(
            text(
                f"""
                SELECT TOP 1 id FROM (
                    SELECT idDocument AS id, 1 AS pri FROM {DOC_TABLE}
                    WHERE cOrderNum = :ord
                    UNION ALL
                    SELECT iDocumentID, 2 FROM {REVIEW_TABLE}
                    WHERE cOrderNum = :ord AND iDocumentID IS NOT NULL
                ) x
                ORDER BY pri, id DESC
                """
            ),
            {"ord": order_num[:50]},
        ).first()
    except Exception:  # noqa: BLE001
        db.rollback()
        return None
    return int(row[0]) if row else None


def link_document(
    db: Session, doc_id: Optional[int], account: str, order_num: Optional[str] = None
) -> None:
    """Record the customer (and, once created, our order) on the document."""
    if not doc_id:
        return
    db.execute(
        text(
            f"""
            UPDATE {DOC_TABLE}
            SET cCustomerAccount = :acc,
                cOrderNum = COALESCE(:ord, cOrderNum)
            WHERE idDocument = :id
            """
        ),
        {"id": doc_id, "acc": account[:20], "ord": (order_num or "")[:50] or None},
    )
    db.commit()


# ---------------------------------------------------------------------------
# Reviews
# ---------------------------------------------------------------------------

_SUMMARY_COLS = """
    idReview, cStatus, cCustomerAccount, cCustomerName, cPONumber, dDeliveryDate,
    fPOTotalIncl, iReviewLines, iDocumentID, cSubmittedBy, dtSubmittedAt,
    cSubmitNote, cReviewedBy, dtReviewedAt, cReviewNote, cOrderNum
"""


def _summary(r) -> dict:
    return dict(
        id=int(r["idReview"]),
        status=r["cStatus"],
        customer_account=r["cCustomerAccount"] or "",
        customer_name=r["cCustomerName"] or "",
        po_number=r["cPONumber"] or "",
        delivery_date=r["dDeliveryDate"],
        po_total_incl=r["fPOTotalIncl"],
        review_lines=int(r["iReviewLines"] or 0),
        document_id=r["iDocumentID"],
        submitted_by=r["cSubmittedBy"] or "",
        submitted_at=r["dtSubmittedAt"],
        submit_note=r["cSubmitNote"] or "",
        reviewed_by=r["cReviewedBy"] or "",
        reviewed_at=r["dtReviewedAt"],
        review_note=r["cReviewNote"] or "",
        order_num=r["cOrderNum"] or "",
    )


def create_review(
    db: Session,
    result: ImportValidation,
    document: ParsedOrder,
    order_date,
    description: Optional[str],
    note: Optional[str],
    username: str,
) -> int:
    row = db.execute(
        text(
            f"""
            INSERT INTO {REVIEW_TABLE}
                (cStatus, cCustomerAccount, cCustomerName, cPONumber, iDocumentID,
                 dOrderDate, dDeliveryDate, cDescription, cDocumentJson,
                 fPOTotalIncl, iReviewLines, cSubmittedBy, cSubmitNote)
            OUTPUT INSERTED.idReview
            VALUES
                ('PENDING', :acc, :name, :po, :doc, :od, :dd, :descr, :json,
                 :total, :lines, :user, :note)
            """
        ),
        {
            "acc": result.customer_account,
            "name": (result.customer_name or "")[:100],
            "po": (document.order_no or "")[:50],
            "doc": document.document_id,
            "od": order_date,
            "dd": result.price_date,
            "descr": (description or "")[:40] or None,
            "json": document.model_dump_json(),
            "total": document.total_incl,
            "lines": sum(1 for l in result.lines
                         if l.needs_review),
            "user": (username or "")[:50],
            "note": (note or "").strip()[:500] or None,
        },
    ).first()
    db.commit()
    return int(row[0])


# A review of a Shoprite EDI order: its document is the order's JSON. Users
# without the EDI Orders right don't see those (2026-12-10). Seeks the
# document by its primary key.
_NOT_EDI = (
    f"NOT EXISTS (SELECT 1 FROM {DOC_TABLE} D "
    f"WHERE D.idDocument = iDocumentID AND D.cFileName LIKE '%.json')"
)


def list_reviews(
    db: Session, status: Optional[str], submitted_by: Optional[str], limit: int = 200,
    include_edi: bool = True,
) -> List[ImportReviewSummary]:
    where, params = [], {"limit": limit}
    if status:
        where.append("cStatus = :status")
        params["status"] = status
    if submitted_by:
        where.append("cSubmittedBy = :user")
        params["user"] = submitted_by
    if not include_edi:
        where.append(_NOT_EDI)
    rows = db.execute(
        text(
            f"""
            SELECT TOP (:limit) {_SUMMARY_COLS}
            FROM {REVIEW_TABLE}
            {"WHERE " + " AND ".join(where) if where else ""}
            ORDER BY CASE cStatus WHEN 'PENDING' THEN 0 ELSE 1 END,
                     dtSubmittedAt DESC
            """
        ),
        params,
    ).mappings().all()
    return [ImportReviewSummary(**_summary(r)) for r in rows]


def customer_groups(db: Session, accounts) -> dict:
    """Account -> (name, corporate group), for grouping history lists
    Corp Group -> Customer (2026-12-14). Blank group = 'Non Corporate'."""
    accounts = sorted({(a or "").strip() for a in accounts if a})
    if not accounts:
        return {}
    from sqlalchemy import bindparam
    rows = db.execute(text(
        "SELECT LTRIM(RTRIM(Account)), Name, ulARCorpGroup FROM dbo.Client WHERE Account IN :a")
        .bindparams(bindparam("a", expanding=True)), {"a": accounts}).all()
    return {a: ((n or "").strip(), (g or "").strip() or "Non Corporate") for a, n, g in rows}


def search_reviews(
    db: Session, date_from, date_to, status: Optional[str], q: str, submitted_by: Optional[str],
    include_edi: bool = True, limit: int = 200,
) -> tuple:
    """History (2026-12-14): reviews already decided (CREATED / REJECTED),
    by the date a supervisor decided them (dtReviewedAt), optionally a
    customer, PO, order number or who submitted it. Newest first, at most
    `limit` (so a wide date range can't load thousands of rows into the
    browser). Returns (reviews, total): total is counted only when the
    limit is hit."""
    where = ["cStatus IN ('CREATED', 'REJECTED')",
             "dtReviewedAt >= :dfrom", "dtReviewedAt < DATEADD(DAY, 1, CAST(:dto AS date))"]
    params = {"dfrom": date_from, "dto": date_to, "n": limit + 1}
    if status:
        where.append("cStatus = :status")
        params["status"] = status
    q = (q or "").strip()[:60]
    if q:
        params["like"] = "%" + q.replace("[", "[[]").replace("%", "[%]").replace("_", "[_]") + "%"
        where.append("(cCustomerAccount LIKE :like OR cCustomerName LIKE :like OR cPONumber LIKE :like "
                     "OR cOrderNum LIKE :like OR cSubmittedBy LIKE :like)")
    if submitted_by:
        where.append("cSubmittedBy = :user")
        params["user"] = submitted_by
    if not include_edi:
        where.append(_NOT_EDI)
    rows = db.execute(text(
        f"""SELECT {_SUMMARY_COLS} FROM {REVIEW_TABLE}
            WHERE {" AND ".join(where)}
            ORDER BY dtReviewedAt DESC, idReview DESC
            OFFSET 0 ROWS FETCH NEXT :n ROWS ONLY"""), params).mappings().all()
    total = len(rows)
    if total > limit:
        total = int(db.execute(text(
            f"SELECT COUNT(*) FROM {REVIEW_TABLE} WHERE {' AND '.join(where)}"),
            {k: v for k, v in params.items() if k != "n"}).scalar() or 0)
    return [ImportReviewSummary(**_summary(r)) for r in rows[:limit]], total


def count_pending_reviews(db: Session, include_edi: bool = True) -> int:
    """Reviews waiting for a supervisor (the badge on Sales Order Entry).
    Runs on a 2-minute timer per supervisor session: an index seek on
    IX_SOImportReview_Status over a tiny table (plus a primary-key seek per
    pending review when EDI reviews are left out). 0 if the table is missing."""
    try:
        return int(db.execute(
            text(f"SELECT COUNT(*) FROM {REVIEW_TABLE} WHERE cStatus = 'PENDING'"
                 + ("" if include_edi else f" AND {_NOT_EDI}"))
        ).scalar() or 0)
    except Exception:  # noqa: BLE001 — table not created yet
        db.rollback()
        return 0


def get_review(db: Session, review_id: int) -> Optional[ImportReviewDetail]:
    r = db.execute(
        text(
            f"""
            SELECT {_SUMMARY_COLS}, dOrderDate, cDescription, cDocumentJson
            FROM {REVIEW_TABLE} WHERE idReview = :id
            """
        ),
        {"id": review_id},
    ).mappings().first()
    if not r:
        return None
    return ImportReviewDetail(
        **_summary(r),
        document=ParsedOrder(**json.loads(r["cDocumentJson"])),
        order_date=r["dOrderDate"],
        description=r["cDescription"] or "",
    )


def close_review(
    db: Session,
    review_id: int,
    status: str,
    username: str,
    note: Optional[str] = None,
    order_num: Optional[str] = None,
) -> bool:
    """PENDING -> CREATED / REJECTED. False when it was no longer pending."""
    res = db.execute(
        text(
            f"""
            UPDATE {REVIEW_TABLE}
            SET cStatus = :status, cReviewedBy = :user, dtReviewedAt = SYSDATETIME(),
                cReviewNote = :note, cOrderNum = :ord
            WHERE idReview = :id AND cStatus = 'PENDING'
            """
        ),
        {
            "id": review_id,
            "status": status,
            "user": (username or "")[:50],
            "note": (note or "").strip()[:500] or None,
            "ord": (order_num or "")[:50] or None,
        },
    )
    db.commit()
    return (res.rowcount or 0) > 0
