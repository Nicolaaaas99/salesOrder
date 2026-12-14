"""Shoprite EDI: storage, fetch and acknowledge (tables in soassistant_setup.sql).

  fetch        GET api/VendorOrder -> the raw response into _tb_SOEdiBatch
               (committed FIRST) -> each order's JSON into _tb_SOImportDocument
               (like an uploaded PDF) -> an inbox row in _tb_SOEdiOrder.
               Never acknowledges.
  acknowledge  a separate admin click: PUT action=A for inbox orders whose raw
               JSON is stored. Refused on PROD (routers/shoprite_edi.py): an
               ack takes the order away from the current EDI provider.

Everything runs on a button click or screen open, keyed by id / env, on small
tables (PERFORMANCE.md). Every API call and admin action is written to
_tb_SOEdiLog; the password / token never reach it (the client redacts).
"""
from __future__ import annotations

import gzip
import hashlib
import json
import logging
from datetime import date
from typing import Dict, Iterable, List, Optional

from sqlalchemy import bindparam, text
from sqlalchemy.orm import Session

from services.order_import import store as import_store
from services.order_import.parsers import ParsedOrder
from services.shoprite_edi.client import LoginError, ShopriteClient, ShopriteError
from services.shoprite_edi.mapping import order_summary, orders_in, to_parsed_order
from services.shoprite_edi.pdf import pdf_file_name, render_order_pdf

logger = logging.getLogger(__name__)

SOURCE = "SHOPRITE"
BATCH_TABLE = "[SOAssistant].dbo._tb_SOEdiBatch"
ORDER_TABLE = "[SOAssistant].dbo._tb_SOEdiOrder"
LOG_TABLE = "[SOAssistant].dbo._tb_SOEdiLog"
STATE_TABLE = "[SOAssistant].dbo._tb_SOEdiState"
DOC_TABLE = import_store.DOC_TABLE


# ---------------------------------------------------------------------------
# Audit log + login block
# ---------------------------------------------------------------------------

def log(
    db: Session, env: str, username: str, action: str, ok: bool,
    batch_id: Optional[int] = None, order_numbers: Iterable[str] = (),
    detail: Optional[str] = None,
) -> None:
    """One audit row, committed on its own (it must survive a later error)."""
    nums = ",".join(str(n) for n in order_numbers if n)
    db.execute(
        text(
            f"""
            INSERT INTO {LOG_TABLE}
                (cSource, cEnv, cUsername, cAction, bOk, iBatchID, cOrderNumbers, cDetail)
            VALUES (:src, :env, :user, :action, :ok, :batch, :nums, :detail)
            """
        ),
        {
            "src": SOURCE, "env": env, "user": (username or "")[:50], "action": action[:20],
            "ok": 1 if ok else 0, "batch": batch_id, "nums": nums or None,
            "detail": (detail or "")[:2000] or None,
        },
    )
    db.commit()


class DbLoginBlock:
    """The client's login block, kept in _tb_SOEdiState (per source + env) so
    it survives restarts and every server process sees it. If the table is
    missing the check FAILS CLOSED: no call is made."""

    def __init__(self, db: Session, env: str, username: str):
        self.db, self.env, self.username = db, env, username

    def reason(self) -> Optional[str]:
        row = self.db.execute(
            text(
                f"SELECT bLoginBlocked, cBlockReason, dtBlockedAt FROM {STATE_TABLE} "
                "WHERE cSource = :src AND cEnv = :env"
            ),
            {"src": SOURCE, "env": self.env},
        ).mappings().first()
        if row and row["bLoginBlocked"]:
            when = row["dtBlockedAt"]
            return f"{row['cBlockReason'] or 'login error'}" + (
                f" (since {when:%Y-%m-%d %H:%M})" if when else ""
            )
        return None

    def set(self, reason: str) -> None:
        self.db.rollback()
        self.db.execute(
            text(
                f"""
                MERGE {STATE_TABLE} AS t
                USING (SELECT :src AS cSource, :env AS cEnv) AS s
                   ON t.cSource = s.cSource AND t.cEnv = s.cEnv
                WHEN MATCHED THEN UPDATE SET
                    bLoginBlocked = 1, cBlockReason = :reason, dtBlockedAt = SYSDATETIME(),
                    cClearedBy = NULL, dtClearedAt = NULL
                WHEN NOT MATCHED THEN INSERT
                    (cSource, cEnv, bLoginBlocked, cBlockReason, dtBlockedAt)
                    VALUES (:src, :env, 1, :reason, SYSDATETIME());
                """
            ),
            {"src": SOURCE, "env": self.env, "reason": reason[:400]},
        )
        self.db.commit()
        log(self.db, self.env, self.username, "LOGIN_BLOCK", False, detail=reason)


def clear_login_block(db: Session, env: str, username: str) -> bool:
    res = db.execute(
        text(
            f"""
            UPDATE {STATE_TABLE}
            SET bLoginBlocked = 0, cClearedBy = :user, dtClearedAt = SYSDATETIME()
            WHERE cSource = :src AND cEnv = :env AND bLoginBlocked = 1
            """
        ),
        {"src": SOURCE, "env": env, "user": (username or "")[:50]},
    )
    db.commit()
    cleared = (res.rowcount or 0) > 0
    if cleared:
        log(db, env, username, "CLEAR_BLOCK", True)
    return cleared


# ---------------------------------------------------------------------------
# Storing a download
# ---------------------------------------------------------------------------

def order_document_bytes(order_json: dict) -> bytes:
    """One order's own JSON, as stored in _tb_SOImportDocument ("Source
    document"). The whole response is kept verbatim in _tb_SOEdiBatch."""
    return json.dumps(order_json, ensure_ascii=False, indent=1).encode("utf-8")


def pack_raw(raw_text: str) -> bytes:
    """The response as stored (2026-12-10): UTF-8 + gzip, ~10x smaller than
    the NVARCHAR text it used to be. unpack_raw gives it back exactly."""
    return gzip.compress(raw_text.encode("utf-8"), compresslevel=9, mtime=0)


def unpack_raw(data: bytes) -> str:
    return gzip.decompress(bytes(data)).decode("utf-8")


def _holder(db: Session, env: str, sha: str, before: Optional[int] = None) -> Optional[int]:
    """The batch that holds this exact response (same SHA-256), if any."""
    return db.execute(
        text(
            f"""
            SELECT TOP 1 idBatch FROM {BATCH_TABLE}
            WHERE cEnv = :env AND cSha256 = :sha AND (bRawGzip IS NOT NULL OR cRawJson IS NOT NULL)
              AND (:before IS NULL OR idBatch < :before)
            ORDER BY idBatch
            """
        ),
        {"env": env, "sha": sha, "before": before},
    ).scalar()


def compact_stored_batches(db: Session) -> int:
    """Rows stored before 2026-12-10 (plain cRawJson): point to an earlier
    identical one, or compress. Nothing is lost: kept forever. Cheap when
    there's nothing left to do (a seek on rows still holding cRawJson)."""
    rows = db.execute(
        text(f"SELECT idBatch, cEnv, cSha256, cRawJson FROM {BATCH_TABLE} WHERE cRawJson IS NOT NULL ORDER BY idBatch")
    ).mappings().all()
    for r in rows:
        same = _holder(db, r["cEnv"], r["cSha256"], before=int(r["idBatch"]))
        if same:
            db.execute(text(f"UPDATE {BATCH_TABLE} SET cRawJson = NULL, iSameAsBatchID = :s WHERE idBatch = :b"),
                       {"s": same, "b": r["idBatch"]})
        else:
            raw = r["cRawJson"]
            db.execute(text(f"""UPDATE {BATCH_TABLE} SET bRawGzip = :z, iRawBytes = :n, cRawJson = NULL
                                WHERE idBatch = :b"""),
                       {"z": pack_raw(raw), "n": len(raw.encode("utf-8")), "b": r["idBatch"]})
        db.commit()
    return len(rows)


def save_batch(db: Session, env: str, username: str, raw_text: str, n_orders: int) -> int:
    """Record the fetch (who, when, how many orders) and keep the response
    exactly as received, forever — compressed, and only once: a response
    identical to one already stored points to it instead of a second copy."""
    try:
        compact_stored_batches(db)
    except Exception:  # noqa: BLE001 — never stop a fetch over the tidy-up
        db.rollback()
        logger.exception("shoprite-edi: could not compact older stored downloads")
    data = raw_text.encode("utf-8")
    sha = hashlib.sha256(data).hexdigest()
    same = _holder(db, env, sha)
    row = db.execute(
        text(
            f"""
            INSERT INTO {BATCH_TABLE} (cSource, cEnv, cFetchedBy, iOrders, cSha256, cRawJson,
                                       bRawGzip, iRawBytes, iSameAsBatchID)
            OUTPUT INSERTED.idBatch
            VALUES (:src, :env, :user, :n, :sha, NULL, :z, :bytes, :same)
            """
        ),
        {
            "src": SOURCE, "env": env, "user": (username or "")[:50], "n": n_orders, "sha": sha,
            "z": None if same else pack_raw(raw_text), "bytes": len(data), "same": same,
        },
    ).first()
    db.commit()
    return int(row[0])


def raw_response(db: Session, batch_id: int) -> Optional[str]:
    """A fetch's response exactly as received (follows a repeat to the copy)."""
    r = db.execute(text(f"SELECT cRawJson, bRawGzip, iSameAsBatchID FROM {BATCH_TABLE} WHERE idBatch = :b"),
                   {"b": batch_id}).mappings().first()
    if not r:
        return None
    if r["bRawGzip"] is not None:
        return unpack_raw(r["bRawGzip"])
    if r["cRawJson"] is not None:
        return r["cRawJson"]
    return raw_response(db, int(r["iSameAsBatchID"])) if r["iSameAsBatchID"] else None


def store_orders(
    db: Session, env: str, username: str, batch_id: int, message: dict, supplier_id: str
) -> dict:
    """Each order's JSON as a document + its inbox row. Returns counts, and
    the inbox ids to check (every order in the download)."""
    new, again, changed, numbers, skipped = 0, 0, 0, [], 0
    ids: List[int] = []
    for raw in orders_in(message):
        parsed = to_parsed_order(raw, supplier_id)
        s = order_summary(raw, parsed)
        no = (s["order_number"] or "").strip()
        if not no:
            skipped += 1
            logger.warning("shoprite-edi: an order in batch %s has no order number", batch_id)
            continue
        doc_id = import_store.save_document(
            db, order_document_bytes(raw), f"Shoprite {no}.json", username, no
        )
        # Our readable PO PDF of it, stored next to the JSON. A failure here
        # never stops the order being stored (made again when it's opened).
        pdf_id = None
        try:
            pdf_id = import_store.save_document(
                db, render_order_pdf(raw, supplier_id), pdf_file_name(no), username, no
            )
        except Exception:  # noqa: BLE001
            db.rollback()
            logger.exception("shoprite-edi: could not make the PDF for order %s", no)
        params = {
            "src": SOURCE, "env": env, "no": no[:30],
            "hdr": (s["order_header_id"] or "")[:30] or None,
            "depot": (s["depot"] or "")[:20] or None,
            "otype": (s["order_type"] or "")[:30] or None,
            "store": (s["store_code"] or "")[:20] or None,
            "sname": (s["store_name"] or "")[:100] or None,
            "od": s["order_date"], "dd": s["delivery_date"],
            "lines": s["lines"], "total": s["total_incl"],
            "doc": doc_id, "pdf": pdf_id, "batch": batch_id,
        }
        existing = db.execute(
            text(
                f"SELECT idEdiOrder, iDocumentID FROM {ORDER_TABLE} "
                "WHERE cSource = :src AND cEnv = :env AND cOrderNumber = :no"
            ),
            params,
        ).mappings().first()
        if existing:
            again += 1
            differs = int(existing["iDocumentID"]) != doc_id
            changed += 1 if differs else 0
            db.execute(
                text(
                    f"""
                    UPDATE {ORDER_TABLE}
                    SET dtLastSeen = SYSDATETIME(), iTimesSeen = iTimesSeen + 1,
                        bChanged = CASE WHEN :differs = 1 THEN 1 ELSE bChanged END,
                        iPdfDocumentID = CASE WHEN :differs = 1 THEN :pdf
                                              ELSE COALESCE(:pdf, iPdfDocumentID) END,
                        iDocumentID = :doc, cOrderHeaderId = :hdr, cDepot = :depot,
                        cOrderType = :otype, cStoreCode = :store, cStoreName = :sname,
                        dOrderDate = :od, dDeliveryDate = :dd, iLines = :lines,
                        fTotalIncl = :total
                    WHERE idEdiOrder = :id
                    """
                ),
                {**params, "id": existing["idEdiOrder"], "differs": 1 if differs else 0},
            )
            ids.append(int(existing["idEdiOrder"]))
        else:
            new += 1
            row = db.execute(
                text(
                    f"""
                    INSERT INTO {ORDER_TABLE}
                        (cSource, cEnv, cOrderNumber, cOrderHeaderId, cDepot, cOrderType,
                         cStoreCode, cStoreName, dOrderDate, dDeliveryDate, iLines,
                         fTotalIncl, iDocumentID, iPdfDocumentID, iBatchID)
                    OUTPUT INSERTED.idEdiOrder
                    VALUES (:src, :env, :no, :hdr, :depot, :otype, :store, :sname, :od, :dd,
                            :lines, :total, :doc, :pdf, :batch)
                    """
                ),
                params,
            ).first()
            ids.append(int(row[0]))
        db.commit()
        numbers.append(no)
    return {"new": new, "seen_again": again, "changed": changed,
            "order_numbers": numbers, "skipped": skipped, "ids": ids}


def fetch_orders(
    db: Session, client: ShopriteClient, env: str, username: str, supplier_id: str
) -> dict:
    """One GET; the response is stored before anything else is done with it.
    Raises LoginError / ShopriteError (already logged)."""
    try:
        message = client.get_new_orders()
    except LoginError:
        raise  # the block (and its log row) were written by DbLoginBlock.set
    except ShopriteError as e:
        db.rollback()
        log(db, env, username, "FETCH", False, detail=str(e))
        raise
    if message is None:
        log(db, env, username, "FETCH", True, detail="305: no new orders")
        return {"batch_id": None, "orders": 0, "new": 0, "seen_again": 0, "changed": 0,
                "order_numbers": [], "skipped": 0}

    raw_text = client.last_text or json.dumps(message, ensure_ascii=False)
    n = len(orders_in(message))
    batch_id = save_batch(db, env, username, raw_text, n)   # stored FIRST
    try:
        summary = store_orders(db, env, username, batch_id, message, supplier_id)
    except Exception as e:  # noqa: BLE001 — the raw batch is safe; say so and stop
        db.rollback()
        logger.exception("shoprite-edi: storing batch %s failed", batch_id)
        log(db, env, username, "FETCH", False, batch_id=batch_id,
            detail=f"Raw response stored (batch {batch_id}), but the orders could not be "
                   f"stored: {str(e)[:300]}")
        raise ShopriteError(
            f"The download was saved (batch {batch_id}) but its orders could not be stored: "
            f"{str(e)[:200]}"
        ) from e
    log(db, env, username, "FETCH", True, batch_id=batch_id,
        order_numbers=summary["order_numbers"],
        detail=f"{n} orders: {summary['new']} new, {summary['seen_again']} seen before"
               f" ({summary['changed']} changed)")
    # Check every order just downloaded, so the inbox shows its problem
    # lines straight away. The orders are already stored: a check that fails
    # never fails the fetch (Re-check runs it again).
    ids = summary.pop("ids", [])
    try:
        checked = check_orders(db, ids, supplier_id)
    except Exception:  # noqa: BLE001
        db.rollback()
        logger.exception("shoprite-edi: checking batch %s failed", batch_id)
        checked = {"checked": 0, "failed": len(ids)}
    return {"batch_id": batch_id, "orders": n, **summary, **checked}


# ---------------------------------------------------------------------------
# Acknowledge
# ---------------------------------------------------------------------------

def stored_for_ack(db: Session, env: str, ids: List[int]) -> List[dict]:
    """The inbox rows whose raw batch AND order document are both stored."""
    if not ids:
        return []
    rows = db.execute(
        text(
            f"""
            SELECT O.idEdiOrder, O.cOrderNumber, O.dtAcknowledgedAt
            FROM {ORDER_TABLE} O
            JOIN {DOC_TABLE} D ON D.idDocument = O.iDocumentID
            JOIN {BATCH_TABLE} B ON B.idBatch = O.iBatchID
            WHERE O.cSource = :src AND O.cEnv = :env AND O.idEdiOrder IN :ids
              AND D.iSizeBytes > 0
            """
        ).bindparams(bindparam("ids", expanding=True)),
        {"src": SOURCE, "env": env, "ids": ids},
    ).mappings().all()
    return [dict(r) for r in rows]


def acknowledge(
    db: Session, client: ShopriteClient, env: str, username: str, ids: List[int]
) -> dict:
    if env != "QA":
        # Belt and braces (the router refuses first): acknowledging on PROD
        # would take the orders away from the current EDI provider.
        raise ShopriteError("Acknowledging is only allowed on QA.")
    rows = stored_for_ack(db, env, ids)
    missing = sorted(set(ids) - {int(r["idEdiOrder"]) for r in rows})
    if missing:
        raise ShopriteError(
            "Not acknowledged: these inbox orders have no stored Shoprite JSON: "
            + ", ".join(str(i) for i in missing)
        )
    numbers = [r["cOrderNumber"] for r in rows]
    try:
        response = client.acknowledge_orders(numbers)
    except LoginError:
        raise
    except ShopriteError as e:
        db.rollback()
        log(db, env, username, "ACK", False, order_numbers=numbers, detail=str(e))
        raise
    resp_text = response if isinstance(response, str) else json.dumps(response)
    db.execute(
        text(
            f"""
            UPDATE {ORDER_TABLE}
            SET dtAcknowledgedAt = SYSDATETIME(), cAcknowledgedBy = :user, cAckResponse = :resp
            WHERE cSource = :src AND cEnv = :env AND idEdiOrder IN :ids
            """
        ).bindparams(bindparam("ids", expanding=True)),
        {"src": SOURCE, "env": env, "ids": [int(r["idEdiOrder"]) for r in rows],
         "user": (username or "")[:50], "resp": (resp_text or "")[:400]},
    )
    db.commit()
    log(db, env, username, "ACK", True, order_numbers=numbers, detail=resp_text)
    return {"acknowledged": numbers, "response": resp_text}


# ---------------------------------------------------------------------------
# Inbox
# ---------------------------------------------------------------------------

_INBOX_COLS = """
    O.idEdiOrder, O.cOrderNumber, O.cOrderHeaderId, O.cDepot, O.cOrderType,
    O.cStoreCode, O.cStoreName, O.dOrderDate, O.dDeliveryDate, O.iLines, O.fTotalIncl,
    O.iDocumentID, O.iPdfDocumentID, O.dtFirstSeen, O.dtLastSeen, O.iTimesSeen, O.bChanged, O.cStatus,
    O.cStatusBy, O.dtStatusAt, O.cStatusNote, O.dtAcknowledgedAt, O.cAcknowledgedBy,
    O.cCheckAccount, O.cCheckJson, O.iProblemLines, O.bCanCreate, O.dtCheckedAt,
    D.cOrderNum, D.cCustomerAccount
"""


def _inbox_row(r) -> dict:
    status = r["cStatus"]
    if status == "NEW" and r["cOrderNum"]:
        status = "CREATED"
    return {
        "id": int(r["idEdiOrder"]),
        "order_number": r["cOrderNumber"],
        "order_header_id": r["cOrderHeaderId"] or "",
        "depot": r["cDepot"] or "",
        "order_type": r["cOrderType"] or "",
        "store_code": r["cStoreCode"] or "",
        "store_name": r["cStoreName"] or "",
        "order_date": r["dOrderDate"],
        "delivery_date": r["dDeliveryDate"],
        "lines": int(r["iLines"] or 0),
        "total_incl": r["fTotalIncl"],
        "document_id": r["iDocumentID"],
        "pdf_document_id": r["iPdfDocumentID"],
        "first_seen": r["dtFirstSeen"],
        "last_seen": r["dtLastSeen"],
        "times_seen": int(r["iTimesSeen"] or 1),
        "changed": bool(r["bChanged"]),
        "status": status,
        "status_by": r["cStatusBy"] or "",
        "status_at": r["dtStatusAt"],
        "status_note": r["cStatusNote"] or "",
        "acknowledged_at": r["dtAcknowledgedAt"],
        "acknowledged_by": r["cAcknowledgedBy"] or "",
        "order_num": (r["cOrderNum"] or "").strip(),
        "customer_account": (r["cCustomerAccount"] or "").strip(),
        # The stored check (check_orders): problem lines without opening it.
        "check_account": (r["cCheckAccount"] or "").strip(),
        "problem_lines": r["iProblemLines"],
        "can_create": None if r["bCanCreate"] is None else bool(r["bCanCreate"]),
        "checked_at": r["dtCheckedAt"],
        "check": _json_or_none(r["cCheckJson"]),
    }


def _json_or_none(s: Optional[str]) -> Optional[dict]:
    if not s:
        return None
    try:
        return json.loads(s)
    except ValueError:
        return None


_OPEN = "O.cStatus = 'NEW' AND D.cOrderNum IS NULL"


def list_inbox(db: Session, env: str, limit: int = 1000) -> List[dict]:
    """The OPEN orders only (not created, not dismissed), with their stored
    check. Older / finished orders are found with search_orders."""
    rows = db.execute(
        text(
            f"""
            SELECT TOP (:limit) {_INBOX_COLS}
            FROM {ORDER_TABLE} O
            LEFT JOIN {DOC_TABLE} D ON D.idDocument = O.iDocumentID
            WHERE O.cSource = :src AND O.cEnv = :env AND {_OPEN}
            ORDER BY O.dDeliveryDate, O.cStoreName, O.cOrderNumber
            """
        ),
        {"src": SOURCE, "env": env, "limit": limit},
    ).mappings().all()
    return [_inbox_row(r) for r in rows]


SEARCH_STATUSES = ("ALL", "OPEN", "CREATED", "DISMISSED")
SEARCH_LIMIT = 200


def search_orders(
    db: Session, env: str, date_field: str, date_from: Optional[date], date_to: Optional[date],
    q: str = "", status: str = "ALL", offset: int = 0, limit: int = SEARCH_LIMIT,
) -> Dict[str, object]:
    """Find Orders: by order or delivery date range (index seek), status and
    free text (order no., store, customer, our sales order). One page."""
    col = "O.dDeliveryDate" if date_field == "delivery" else "O.dOrderDate"
    where = ["O.cSource = :src", "O.cEnv = :env"]
    params: Dict[str, object] = {"src": SOURCE, "env": env, "off": max(0, offset),
                                 "lim": max(1, min(limit, SEARCH_LIMIT))}
    if date_from:
        where.append(f"{col} >= :dfrom")
        params["dfrom"] = date_from
    if date_to:
        where.append(f"{col} <= :dto")
        params["dto"] = date_to
    status = (status or "ALL").upper()
    if status == "OPEN":
        where.append(_OPEN)
    elif status == "CREATED":
        where.append("D.cOrderNum IS NOT NULL")
    elif status == "DISMISSED":
        where.append("O.cStatus = 'DISMISSED'")
    for i, term in enumerate(t for t in (q or "").split() if t):
        key = f"q{i}"
        params[key] = f"%{term[:40]}%"
        where.append(
            f"(O.cOrderNumber LIKE :{key} OR O.cStoreCode LIKE :{key} OR O.cStoreName LIKE :{key}"
            f" OR O.cCheckAccount LIKE :{key} OR D.cCustomerAccount LIKE :{key}"
            f" OR D.cOrderNum LIKE :{key})"
        )
    sql_where = " AND ".join(where)
    total = db.execute(
        text(f"SELECT COUNT(*) FROM {ORDER_TABLE} O "
             f"LEFT JOIN {DOC_TABLE} D ON D.idDocument = O.iDocumentID WHERE {sql_where}"),
        params,
    ).scalar() or 0
    rows = db.execute(
        text(
            f"""
            SELECT {_INBOX_COLS}
            FROM {ORDER_TABLE} O
            LEFT JOIN {DOC_TABLE} D ON D.idDocument = O.iDocumentID
            WHERE {sql_where}
            ORDER BY {col} DESC, O.cStoreName, O.cOrderNumber
            OFFSET :off ROWS FETCH NEXT :lim ROWS ONLY
            """
        ),
        params,
    ).mappings().all()
    return {"total": int(total), "orders": [_inbox_row(r) for r in rows]}


# ---------------------------------------------------------------------------
# Checking orders (the Order Import checks, stored for the inbox)
# ---------------------------------------------------------------------------

# The lines the inbox shows: same as "Only lines needing attention".
_FINE = ("OK", "EXCLUDED", "REMOVED")


def store_customers(db: Session, store_code: str) -> List[dict]:
    """Customers whose store code is the order's, and which are corporate."""
    from routers.lookups import is_corporate_customer
    from services.order_import.validate import _customers_with_store_code

    if not store_code:
        return []
    return [
        {"account": m.account, "name": m.name, "corporate": is_corporate_customer(db, m.account)}
        for m in _customers_with_store_code(db, store_code)
    ]


def suggested_account(customers: List[dict]) -> Optional[str]:
    corporate = [c for c in customers if c["corporate"]]
    return corporate[0]["account"] if len(corporate) == 1 else None


def _customer_dc_warehouse(db: Session, account: str) -> Optional[str]:
    from services.dc_warehouse import warehouse_for_dist_centre

    row = db.execute(
        text("SELECT ulARDistCentre FROM dbo.Client WHERE Account = :a"), {"a": account},
    ).first()
    return warehouse_for_dist_centre(row[0] if row else None)


def _summary_of(result, warehouse: Optional[str]) -> dict:
    problems = [l for l in result.lines if l.status not in _FINE]
    return {
        "account": result.customer_account,
        "name": result.customer_name,
        "warehouse": warehouse,
        "delivery_date": result.price_date.isoformat() if result.price_date else None,
        "total_lines": len(result.lines),
        "issues": [
            {"code": i.code, "message": i.message, "blocking": i.blocking}
            for i in result.issues if i.code != "LINES"
        ],
        "lines": [
            {
                # The order screen's columns (the inbox shows them the same way).
                "line_no": l.line_no, "status": l.status, "item_code": l.item_code,
                "barcode": l.barcode, "description": l.description, "qty": l.qty,
                "doc_pack_qty": l.doc_pack_qty, "doc_pack_size": l.doc_pack_size,
                "stock_code": l.stock_code, "stock_description": l.stock_description,
                "doc_unit_incl": l.doc_unit_incl, "doc_unit_excl": l.doc_unit_excl,
                "evo_unit_incl": l.evo_unit_incl, "evo_unit_excl": l.evo_unit_excl,
                "price_source": l.price_source,
                "doc_line_incl": l.doc_line_incl,
                "line_incl": l.line_incl if l.unit_incl is not None else None,
                "price_differs": l.price_differs, "needs_review": l.needs_review,
                "issues": l.issues, "notes": l.notes,
            }
            for l in problems
        ],
        "can_create": result.can_create,
        "can_submit_review": result.can_submit_review,
        "pending_reviews": result.pending_reviews,
        "duplicate_orders": result.duplicate_orders,
        "order_incl": result.totals.order_incl,
        "doc_incl": result.totals.doc_incl,
    }


def check_order(
    db: Session, edi_id: int, supplier_id: str, account: Optional[str] = None,
) -> Optional[dict]:
    """Run the Order Import checks on one inbox order and store the result.

    The customer is the one given, else the one checked before, else the one
    corporate customer carrying the store code. Prices are for the delivery
    date in the customer's DC (what the order would be created in), checked
    as an agent: a price a supervisor must set shows as a problem."""
    from services.order_import import validate as v

    row = get_inbox_order(db, edi_id)
    if not row:
        return None
    parsed = parsed_from_document(db, row["document_id"], supplier_id)
    if parsed is None:
        summary, problems, can_create, acct, whse = (
            {"error": "The stored Shoprite order could not be read."}, None, False, None, None)
    else:
        acct = (account or row.get("check_account") or "").strip() or None
        custs: List[dict] = []
        if not acct:
            custs = store_customers(db, parsed.store_code)
            acct = suggested_account(custs)
        customer = v.load_customer(db, acct) if acct else None
        if not customer:
            summary = {
                "account": None, "needs_customer": True, "store_customers": custs,
                "total_lines": len(parsed.lines), "lines": [],
                "issues": [{
                    "code": "NO_CUSTOMER", "blocking": True,
                    "message": (f"No single corporate customer has store code {parsed.store_code}: "
                                "choose the customer."),
                }],
                "can_create": False, "can_submit_review": False,
            }
            problems, can_create, whse = None, False, None
        else:
            whse = _customer_dc_warehouse(db, customer["account"])
            delivery = parsed.delivery_from or parsed.order_date or date.today()
            result = v.validate_import(db, customer, parsed, delivery, whse)
            summary = _summary_of(result, whse)
            problems, can_create = len(summary["lines"]), result.can_create
            acct = customer["account"]
    db.execute(
        text(
            f"""
            UPDATE {ORDER_TABLE}
            SET cCheckAccount = :acct, cCheckWhse = :whse, cCheckJson = :js,
                iProblemLines = :n, bCanCreate = :ok, dtCheckedAt = SYSDATETIME()
            WHERE idEdiOrder = :id
            """
        ),
        {"id": edi_id, "acct": (acct or None), "whse": whse, "n": problems,
         "ok": 1 if can_create else 0, "js": json.dumps(summary, default=str)},
    )
    db.commit()
    return summary


def check_orders(
    db: Session, ids: Iterable[int], supplier_id: str, account: Optional[str] = None,
) -> Dict[str, int]:
    """Check several orders; one that fails is stored as an error and the
    rest carry on."""
    done = failed = 0
    for edi_id in ids:
        try:
            check_order(db, int(edi_id), supplier_id, account)
            done += 1
        except Exception as e:  # noqa: BLE001
            db.rollback()
            failed += 1
            logger.exception("shoprite-edi: checking inbox order %s failed", edi_id)
            try:
                db.execute(
                    text(f"UPDATE {ORDER_TABLE} SET cCheckJson = :js, dtCheckedAt = SYSDATETIME() "
                         "WHERE idEdiOrder = :id"),
                    {"id": int(edi_id), "js": json.dumps({"error": f"Could not check: {str(e)[:200]}"})},
                )
                db.commit()
            except Exception:  # noqa: BLE001
                db.rollback()
    return {"checked": done, "failed": failed}


def open_ids_with_item(db: Session, env: str, item_code: str, limit: int = 100) -> List[int]:
    """Open orders whose stored problem lines include this article (to check
    again after it was mapped)."""
    code = (item_code or "").strip()
    if not code:
        return []
    rows = db.execute(
        text(
            f"""
            SELECT TOP (:lim) O.idEdiOrder
            FROM {ORDER_TABLE} O
            LEFT JOIN {DOC_TABLE} D ON D.idDocument = O.iDocumentID
            WHERE O.cSource = :src AND O.cEnv = :env AND {_OPEN}
              AND O.cCheckJson LIKE :pat
            """
        ),
        {"src": SOURCE, "env": env, "lim": limit, "pat": f'%"item_code": "{code}"%'},
    ).all()
    return [int(r[0]) for r in rows]


def get_inbox_order(db: Session, edi_id: int) -> Optional[dict]:
    r = db.execute(
        text(
            f"""
            SELECT {_INBOX_COLS}, O.cEnv
            FROM {ORDER_TABLE} O
            LEFT JOIN {DOC_TABLE} D ON D.idDocument = O.iDocumentID
            WHERE O.idEdiOrder = :id AND O.cSource = :src
            """
        ),
        {"id": edi_id, "src": SOURCE},
    ).mappings().first()
    if not r:
        return None
    return {**_inbox_row(r), "env": r["cEnv"]}


def is_edi_document(db: Session, doc_id: int, file_name: str) -> bool:
    """A Shoprite order's JSON, or our PO PDF made from one (both need the
    EDI Orders right to open). One keyed lookup for PDFs only."""
    name = (file_name or "").lower()
    if name.endswith(".json"):
        return True
    if not name.startswith("shoprite "):
        return False
    try:
        return db.execute(
            text(f"SELECT TOP 1 1 FROM {ORDER_TABLE} WHERE iPdfDocumentID = :id"),
            {"id": doc_id},
        ).first() is not None
    except Exception:  # noqa: BLE001 — EDI tables not created: not an EDI document
        db.rollback()
        return False


def ensure_pdf(db: Session, json_doc_id: int, username: str, supplier_id: str) -> Optional[int]:
    """The id of our PO PDF for a stored Shoprite order JSON, making and
    storing it if it isn't there yet (orders fetched before 2026-12-10, or a
    PDF that failed at fetch). The PDF document is kept in step with the JSON
    document's customer / sales order, so it opens under the same name.
    None when `json_doc_id` isn't a Shoprite JSON document."""
    row = db.execute(
        text(f"SELECT TOP 1 idEdiOrder, iPdfDocumentID FROM {ORDER_TABLE} "
             "WHERE iDocumentID = :id ORDER BY idEdiOrder DESC"),
        {"id": json_doc_id},
    ).mappings().first()
    pdf_id = int(row["iPdfDocumentID"]) if row and row["iPdfDocumentID"] else None
    if pdf_id is None:
        doc = import_store.get_document(db, json_doc_id)
        if not doc or not str(doc.get("cFileName") or "").lower().endswith(".json"):
            return None
        try:
            order_json = json.loads(bytes(doc["bData"]).decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return None
        no = doc.get("cPONumber") or ""
        pdf_id = import_store.save_document(   # same JSON -> same PDF -> same row
            db, render_order_pdf(order_json, supplier_id), pdf_file_name(no), username, no
        )
        if row:
            db.execute(
                text(f"UPDATE {ORDER_TABLE} SET iPdfDocumentID = :pdf WHERE idEdiOrder = :id"),
                {"pdf": pdf_id, "id": row["idEdiOrder"]},
            )
    db.execute(
        text(
            f"""
            UPDATE P
            SET P.cCustomerAccount = J.cCustomerAccount, P.cOrderNum = J.cOrderNum
            FROM {DOC_TABLE} P
            JOIN {DOC_TABLE} J ON J.idDocument = :json
            WHERE P.idDocument = :pdf
            """
        ),
        {"json": json_doc_id, "pdf": pdf_id},
    )
    db.commit()
    return pdf_id


def parsed_from_document(db: Session, document_id: int, supplier_id: str) -> Optional[ParsedOrder]:
    """The ParsedOrder for a stored Shoprite order document (exactly what
    Shoprite sent), or None when it isn't one."""
    doc = import_store.get_document(db, document_id)
    if not doc or not str(doc.get("cFileName") or "").lower().endswith(".json"):
        return None
    try:
        order_json = json.loads(bytes(doc["bData"]).decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None
    parsed = to_parsed_order(order_json, supplier_id)
    parsed.document_id = document_id
    return parsed


def set_status(
    db: Session, edi_id: int, status: str, username: str, note: Optional[str], env: str,
    order_number: str,
) -> bool:
    res = db.execute(
        text(
            f"""
            UPDATE {ORDER_TABLE}
            SET cStatus = :status, cStatusBy = :user, dtStatusAt = SYSDATETIME(),
                cStatusNote = :note
            WHERE idEdiOrder = :id AND cSource = :src
            """
        ),
        {"id": edi_id, "src": SOURCE, "status": status, "user": (username or "")[:50],
         "note": (note or "").strip()[:400] or None},
    )
    db.commit()
    ok = (res.rowcount or 0) > 0
    if ok:
        log(db, env, username, "DISMISS" if status == "DISMISSED" else "REOPEN", True,
            order_numbers=[order_number], detail=note)
    return ok


def dismiss_many(db: Session, env: str, ids: List[int], username: str, note: str) -> List[str]:
    """Dismiss several open inbox orders at once (admins). Only orders still
    open are touched: not dismissed already, and no sales order created from
    them. One audit row lists every order number. Nothing goes to Shoprite."""
    if not ids:
        return []
    rows = db.execute(
        text(
            f"""
            SELECT O.idEdiOrder, O.cOrderNumber
            FROM {ORDER_TABLE} O
            LEFT JOIN {DOC_TABLE} D ON D.idDocument = O.iDocumentID
            WHERE O.cSource = :src AND O.cEnv = :env AND O.cStatus = 'NEW'
              AND D.cOrderNum IS NULL AND O.idEdiOrder IN :ids
            """
        ).bindparams(bindparam("ids", expanding=True)),
        {"src": SOURCE, "env": env, "ids": ids},
    ).mappings().all()
    if not rows:
        return []
    open_ids = [int(r["idEdiOrder"]) for r in rows]
    db.execute(
        text(
            f"""
            UPDATE {ORDER_TABLE}
            SET cStatus = 'DISMISSED', cStatusBy = :user, dtStatusAt = SYSDATETIME(),
                cStatusNote = :note
            WHERE cSource = :src AND cEnv = :env AND cStatus = 'NEW' AND idEdiOrder IN :ids
            """
        ).bindparams(bindparam("ids", expanding=True)),
        {"src": SOURCE, "env": env, "ids": open_ids, "user": (username or "")[:50],
         "note": (note or "").strip()[:400] or None},
    )
    db.commit()
    numbers = [r["cOrderNumber"] for r in rows]
    log(db, env, username, "DISMISS", True, order_numbers=numbers,
        detail=f"Dismissed {len(numbers)} at once: {note}")
    return numbers


def state(db: Session, env: str) -> Dict[str, object]:
    """Login block for the screen. A missing table reads as 'not set up'."""
    try:
        reason = DbLoginBlock(db, env, "").reason()
        return {"login_blocked": bool(reason), "block_reason": reason or "", "ready": True}
    except Exception:  # noqa: BLE001 — soassistant_setup.sql not run yet
        db.rollback()
        return {"login_blocked": False, "block_reason": "", "ready": False}
