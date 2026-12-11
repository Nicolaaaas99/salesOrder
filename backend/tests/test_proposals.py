"""Prop Docs (services/proposals.py) — the DB-free rules (2026-12-10)."""
import pytest
from fastapi import HTTPException

from services import proposals as pr

PDF = b"%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n%%EOF\n"


def test_a_real_pdf_is_accepted():
    pr.check_pdf(PDF, "deal.pdf")
    # Some scanners put a few bytes before the header.
    pr.check_pdf(b"\xef\xbb\xbf  " + PDF, "scan.pdf")


@pytest.mark.parametrize("data", [
    b"\xff\xd8\xff\xe0\x00\x10JFIF",          # a .jpg renamed to .pdf
    b"PK\x03\x04\x14\x00\x06\x00",            # a .docx / .xlsx renamed
    b"From: Albert Visser\r\nSubject: deal", # an e-mail
])
def test_other_files_are_refused_even_if_named_pdf(data):
    with pytest.raises(HTTPException) as e:
        pr.check_pdf(data, "deal.pdf")
    assert e.value.status_code == 400


def test_empty_and_too_big_are_refused():
    with pytest.raises(HTTPException):
        pr.check_pdf(b"", "x.pdf")
    with pytest.raises(HTTPException) as e:
        pr.check_pdf(PDF + b"0" * pr.MAX_PDF_BYTES, "big.pdf")
    assert e.value.status_code == 413


def test_send_needs_a_linked_prop_doc_with_a_pdf():
    # nothing linked
    msg = pr.missing_proposal_message("DEAL", False, 0, 0)
    assert msg == "Link the Proposal Document to this deal load before sending or approving it."
    assert "price batch" in pr.missing_proposal_message("PRICE", False, 0, 0)
    # linked, but no PDF (or only removed ones)
    assert "no PDF" in pr.missing_proposal_message("PRICE", False, 1, 0)
    # linked with a PDF
    assert pr.missing_proposal_message("DEAL", False, 1, 1) is None
    # made by the app itself (warehouse / PO fix): the reason is enough
    assert pr.missing_proposal_message("PRICE", True, 0, 0) is None
