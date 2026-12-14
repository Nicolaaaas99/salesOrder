"""Expected schema + module fingerprints from backend/sql/soassistant_setup.sql.

Prints the T-SQL VALUES lists that sql/diagnostics/check_pricing_golive.sql
compares the live database with. Re-run it after changing soassistant_setup.sql
and paste its output over the "-- BEGIN GENERATED" ... "-- END GENERATED"
block of the check script:

    .venv\\Scripts\\python.exe scripts\\sql_fingerprints.py            # working tree
    .venv\\Scripts\\python.exe scripts\\sql_fingerprints.py --rev HEAD # a commit

Fingerprint of a view / function / procedure = SHA-256 (as UTF-16LE) of its
text keeping ONLY the printable ASCII characters 33..126, with CREATE OR
ALTER read as CREATE (SQL Server stores it so), from "CREATE<kind>dbo.<name>"
on (the comments above CREATE are not always stored). Whitespace, line
endings and non-ASCII comment characters that SSMS may store differently
don't count; a changed comment INSIDE the body does. The check script works
out the same over sys.sql_modules.definition (checked against a dev copy).

Reads files only; never connects to a database.
"""
from __future__ import annotations

import argparse
import hashlib
import re
import subprocess
import sys
from pathlib import Path

SQL = Path(__file__).resolve().parents[1] / "sql" / "soassistant_setup.sql"

# Tables the go-live check covers (pricing, deals, Prop Docs, rights, PO prices).
TABLE_PREFIXES = ("_tb_SOPrice", "_tb_SOPricing", "_tb_SODeal", "_tb_SOProposal", "_tb_SORoleRight",
                  "_tb_SOAppUserRight", "_tb_SOAppUsers", "_tb_SOImportPriceDecision")
# Modules the pricing / deals / intake code calls.
PRICING_MODULES = {"_sp_SOApplyScheduledPrices", "_fn_SOCustomerPriceAsOf", "_vw_SOActiveDeals",
                   "_vw_SOPriceListPrices", "_fn_SOOrderIntake"}

_GO = re.compile(r"^\s*GO\s*$", re.I | re.M)
_MODULE = re.compile(r"CREATE\s+(?:OR\s+ALTER\s+)?(VIEW|FUNCTION|PROCEDURE)\s+(?:dbo\.)?\[?(\w+)\]?", re.I)
_TABLE = re.compile(r"CREATE\s+TABLE\s+\[SOAssistant\]\.dbo\.(\w+)\s*\((.*?)\n\s*\);", re.I | re.S)
_ADD_COL = re.compile(r"ALTER\s+TABLE\s+\[SOAssistant\]\.dbo\.(\w+)\s+ADD\s+(?!CONSTRAINT)(.*?)(?:;|\n\s*\n|$)",
                      re.I | re.S)
_COL = re.compile(r"^\s*([a-zA-Z]\w*)\s+([A-Z]+\d?)\s*(\(\s*[\w\s,]+\))?", re.M)
_INDEX = re.compile(r"CREATE\s+(?:UNIQUE\s+)?(?:NONCLUSTERED\s+)?INDEX\s+(\w+)\s+ON\s+\[SOAssistant\]\.dbo\.(\w+)", re.I)
_CONSTRAINT = re.compile(r"CONSTRAINT\s+(\w+)\s+(PRIMARY KEY|UNIQUE|CHECK|FOREIGN KEY|DEFAULT)", re.I)

_SKIP_WORDS = {"CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK", "FOREIGN", "REFERENCES", "INDEX", "DEFAULT"}


def fingerprint(text: str, kind: str, name: str) -> str:
    kept = "".join(c for c in text if 33 <= ord(c) <= 126)
    # SQL Server stores CREATE OR ALTER as CREATE, and doesn't always keep
    # the comments above it: start at "CREATE<kind>dbo.<name>".
    kept = re.sub("CREATEORALTER", "CREATE", kept, flags=re.I)
    up = kept.upper()
    start = up.find(f"CREATE{kind}DBO.{name}".upper())
    if start < 0:
        start = up.find(f"CREATE{kind}{name}".upper())      # created without "dbo."
    if start < 0:
        raise ValueError(f"CREATE {kind} dbo.{name} not found")
    return "0x" + hashlib.sha256(kept[start:].encode("utf-16-le")).hexdigest().upper()


def _type(name: str, args: str | None) -> str:
    name = name.lower()
    args = re.sub(r"\s+", "", (args or "").lower())
    if name in ("int", "bigint", "bit", "date", "float", "smallint", "tinyint", "datetime"):
        return name
    if not args:
        args = {"datetime2": "(7)", "decimal": "(18,0)"}.get(name, "")
    return name + args


def read(rev: str | None) -> str:
    if rev:
        return subprocess.run(["git", "show", f"{rev}:backend/sql/soassistant_setup.sql"], capture_output=True,
                              check=True, cwd=SQL.parents[2]).stdout.decode("utf-8")
    return SQL.read_text(encoding="utf-8")


def modules(sql: str):
    out = {}
    for batch in _GO.split(sql):
        m = _MODULE.search(batch)
        if m and not re.search(r"^\s*(IF|DROP|SELECT|UPDATE|INSERT|DECLARE|USE)\b", batch[:m.start()], re.I | re.M):
            kind = m.group(1).upper()
            out[m.group(2)] = (kind, fingerprint(batch.strip(), kind, m.group(2)))
    return out


def _cols(body: str):
    for line in body.splitlines():
        m = _COL.match(line)
        if m and m.group(1).upper() not in _SKIP_WORDS:
            yield m.group(1), _type(m.group(2), m.group(3))


def tables(sql: str):
    cols, seen = [], set()
    for m in _TABLE.finditer(sql):
        t = m.group(1)
        if t.startswith(TABLE_PREFIXES):
            for c, ty in _cols(m.group(2)):
                if (t, c) not in seen:
                    seen.add((t, c))
                    cols.append((t, c, ty))
    for m in _ADD_COL.finditer(sql):
        t = m.group(1)
        if t.startswith(TABLE_PREFIXES):
            for c, ty in _cols(m.group(2)):
                if (t, c) not in seen:
                    seen.add((t, c))
                    cols.append((t, c, ty))
    return cols


_STMT = re.compile(r"(CREATE\s+TABLE|ALTER\s+TABLE)\s+\[SOAssistant\]\.dbo\.(\w+)(.*?)(?=;|\n\s*GO\s*\n|$)",
                   re.I | re.S)
_DROP = re.compile(r"DROP\s+CONSTRAINT\s+(\w+)", re.I)


def indexes(sql: str):
    """Indexes + named constraints as they stand after the whole script ran:
    replayed in file order (a constraint dropped and not re-added is gone)."""
    out = []
    for m in _INDEX.finditer(sql):
        if m.group(2).startswith(TABLE_PREFIXES):
            out.append((m.group(2), m.group(1), "INDEX"))
    live: dict = {}
    code = re.sub(r"--[^\n]*", "", sql)      # comments hold ';' that would end a statement early
    for m in _STMT.finditer(code):
        table, body = m.group(2), m.group(3)
        if not table.startswith(TABLE_PREFIXES):
            continue
        for d in _DROP.finditer(body):
            live.pop(d.group(1), None)
        for c in _CONSTRAINT.finditer(body):
            live[c.group(1)] = (table, c.group(1), c.group(2).upper())
    out.extend(live.values())
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--rev", default="HEAD",
                    help="git revision = what should be live (default HEAD; '' = the working tree)")
    ap.add_argument("--next", default="",
                    help="revision of the NEXT release, shown as 'pending' (default: the working tree)")
    a = ap.parse_args(argv)
    sql = read(a.rev or None)
    nxt = modules(read(a.next or None))
    src = f"{a.rev or 'working tree'}; next = {a.next or 'working tree'}"
    print(f"-- BEGIN GENERATED by backend/scripts/sql_fingerprints.py ({src}) - do not edit by hand")
    print("INSERT INTO #mod (Name, Kind, Area, Fp, FpNext) VALUES")
    mods = sorted(modules(sql).items())
    rows = []
    for n, (k, f) in mods:
        fn = nxt.get(n, (k, f))[1]
        rows.append(f"    ('{n}', '{k}', '{'pricing' if n in PRICING_MODULES else 'other'}', {f}, "
                    f"{fn if fn != f else 'NULL'})")
    print(",\n".join(rows) + ";")
    sql = read(a.next or None)       # tables / indexes: the newest (a superset)
    print("INSERT INTO #col (Tbl, Col, Ty) VALUES")
    print(",\n".join(f"    ('{t}', '{c}', '{ty}')" for t, c, ty in tables(sql)) + ";")
    print("INSERT INTO #idx (Tbl, Name, Kind) VALUES")
    print(",\n".join(f"    ('{t}', '{n}', '{k}')" for t, n, k in indexes(sql)) + ";")
    print("-- END GENERATED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
