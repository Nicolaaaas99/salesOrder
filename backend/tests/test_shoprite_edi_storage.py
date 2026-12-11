"""Shoprite EDI downloads are kept forever, compressed (2026-12-10):
pack_raw / unpack_raw must give the response back exactly."""
from services.shoprite_edi.inbox import pack_raw, unpack_raw


def test_compressed_download_reads_back_exactly():
    raw = '{"orders": [' + ",".join('{"n": %d, "store": "Usave Mokopane", "qty": 12}' % i for i in range(300)) + "]}"
    packed = pack_raw(raw)
    assert unpack_raw(packed) == raw
    assert len(packed) < len(raw.encode("utf-8")) / 5      # JSON compresses well


def test_non_ascii_text_survives():
    raw = '{"store": "Spar Venda — Thohoyandou", "note": "Café ✓"}'
    assert unpack_raw(pack_raw(raw)) == raw


def test_same_text_packs_to_the_same_bytes():
    # mtime=0: no timestamp inside, so the stored bytes are stable.
    assert pack_raw("same") == pack_raw("same")
