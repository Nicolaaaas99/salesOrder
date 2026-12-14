"""The go-live check script (sql/diagnostics/check_pricing_golive.sql) must
agree with soassistant_setup.sql: change the schema without regenerating its
GENERATED block (scripts/sql_fingerprints.py) and these fail, instead of the
check script reporting false FAILs on the server."""
import re
import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND / "scripts"))
import sql_fingerprints as fp  # noqa: E402

CHECK = (BACKEND / "sql" / "diagnostics" / "check_pricing_golive.sql").read_text(encoding="utf-8")
SQL = fp.read(None)


def _block():
    m = re.search(r"-- BEGIN GENERATED.*?\n(.*?)-- END GENERATED", CHECK, re.S)
    assert m, "GENERATED block missing"
    return m.group(1)


def test_every_module_matches_the_working_tree():
    """Fp (deployed release) or FpNext (next release) = the working tree."""
    mods = fp.modules(SQL)
    rows = re.findall(r"\('(\w+)', '(\w+)', '(\w+)', (0x[0-9A-F]+), (0x[0-9A-F]+|NULL)\)", _block())
    assert {r[0] for r in rows} == set(mods), "modules added / removed: regenerate the block"
    for name, kind, _area, f, nxt in rows:
        assert mods[name][0] == kind
        assert mods[name][1] in (f, nxt), f"{name}: regenerate the block"


def test_columns_and_constraints_match_the_working_tree():
    block = _block()
    cols = set(re.findall(r"\('(_tb_\w+)', '(\w+)', '([\w(),]+)'\)", block.split("INSERT INTO #idx")[0]))
    assert cols == set(fp.tables(SQL))
    idx = set(re.findall(r"\('(_tb_\w+)', '(\w+)', '([A-Z ]+)'\)", block.split("INSERT INTO #idx")[1]))
    assert idx == set(fp.indexes(SQL))


def test_parser_sees_the_later_schema_changes():
    cols = set(fp.tables(SQL))
    assert ("_tb_SOPriceChange", "cInclExcl", "char(1)") in cols
    assert ("_tb_SOPriceBatch", "dEvoDate", "date") in cols
    assert ("_tb_SODealChange", "iLineKey", "int") in cols
    names = {n for _t, n, _k in fp.indexes(SQL)}
    assert "UQ__tb_SODealChange_Line" in names
    assert "UQ__tb_SODealChange" not in names            # dropped by a later step
    assert "CK__tb_SOPriceChange_EnteredAs" in names     # comments with ';' don't cut the table short


def test_fingerprint_ignores_layout_comments_above_and_create_or_alter():
    a = "-- note; above\nCREATE OR ALTER VIEW dbo.v AS\nSELECT 1 AS x -- inside\n"
    b = "CREATE   VIEW dbo.v AS\r\n    SELECT 1   AS x -- inside"
    assert fp.fingerprint(a, "VIEW", "v") == fp.fingerprint(b, "VIEW", "v")
    assert fp.fingerprint(a, "VIEW", "v") != fp.fingerprint(a.replace("1", "2"), "VIEW", "v")
