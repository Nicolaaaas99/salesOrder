import os
from dotenv import load_dotenv

load_dotenv()

# Company DB — the tenant's live Evolution database
SERVER           = os.getenv("DB_SERVER")
DB_USERNAME      = os.getenv("DB_USERNAME")
DB_PASSWORD      = os.getenv("DB_PASSWORD")
COMPANY_DATABASE = os.getenv("COMPANY_DATABASE")

# Common DB — SageCommon (licenses, users, etc.).
# Can live on a different server; falls back to the company server if unset.
COMMON_SERVER    = os.getenv("COMMON_SERVER",   SERVER)
COMMON_USERNAME  = os.getenv("COMMON_USERNAME", DB_USERNAME)
COMMON_PASSWORD  = os.getenv("COMMON_PASSWORD", DB_PASSWORD)
COMMON_DATABASE  = os.getenv("COMMON_DATABASE", "SageCommon")

# Performance guards (see PERFORMANCE.md).
# Any single SQL statement running longer than this is cancelled by the driver.
DB_QUERY_TIMEOUT_SECONDS = int(os.getenv("DB_QUERY_TIMEOUT_SECONDS", "30"))
# Statements slower than this are logged as "SLOW SQL" with the API path.
DB_SLOW_QUERY_SECONDS    = float(os.getenv("DB_SLOW_QUERY_SECONDS", "1.0"))
# Whole API requests slower than this are logged as "SLOW REQUEST".
SLOW_REQUEST_SECONDS     = float(os.getenv("SLOW_REQUEST_SECONDS", "2.0"))

# Order Import: how far (in rand, incl VAT) our order total may differ from
# the purchase order's total before the import is blocked. Prices are
# checked per line to the cent; this only absorbs cent-rounding on VAT
# lines (e.g. 50 x R12.26 excl = R613.00 vs the PO's R613.04).
ORDER_IMPORT_TOTAL_TOLERANCE = float(os.getenv("ORDER_IMPORT_TOTAL_TOLERANCE", "1.00"))

# Shoprite (Checkers) EDI order download (services/shoprite_edi). The
# credentials are read by services.shoprite_edi.client.Config only when an
# admin fetches; they are never logged or returned. QA only by default: PROD
# is refused unless SHOPRITE_ALLOW_PROD=1 (and acknowledging is refused on
# PROD regardless; see routers/shoprite_edi.py).
# Switched OFF unless SHOPRITE_EDI_ENABLED=1 (2026-12-11): the code ships,
# but the EDI Orders card and API are hidden from everyone, admins too.
SHOPRITE_EDI_ENABLED = os.getenv("SHOPRITE_EDI_ENABLED") == "1"
SHOPRITE_ENV         = (os.getenv("SHOPRITE_ENV") or "QA").strip().upper()
SHOPRITE_ALLOW_PROD  = os.getenv("SHOPRITE_ALLOW_PROD") == "1"
SHOPRITE_SUPPLIER_ID = (os.getenv("SHOPRITE_SUPPLIER_ID") or "441501").strip()

# Login sessions expire after this many hours with no request at all. An app
# that is open and visible stays signed in (its 60 s heartbeat counts as
# activity); a forgotten or closed session dies instead of living until the
# backend restarts.
SESSION_IDLE_HOURS = float(os.getenv("SESSION_IDLE_HOURS", "12"))

DLL_PATH     = os.getenv("DLL_PATH")
LICENSE_KEY  = os.getenv("LICENSE_KEY")
LICENSE_CODE = os.getenv("LICENSE_CODE")

# DEV ONLY (2026-12-02): skip the Evolution SDK password check at login while
# the SDK registration is expired. The user must still be an active
# Evolution agent with an active row on Users & Roles; ONLY the password
# isn't checked. Works only against a local SQL Server (DB_SERVER localhost /
# "." / "(local)") so it can never take effect on the production box.
# Set DEV_SKIP_SDK_LOGIN=1 in backend/.env; remove it once registered again.
_LOCAL_SERVER = (SERVER or "").lower().startswith(("localhost", ".\\", "(local)", "127.0.0.1"))
DEV_SKIP_SDK_LOGIN = os.getenv("DEV_SKIP_SDK_LOGIN") == "1" and _LOCAL_SERVER
if os.getenv("DEV_SKIP_SDK_LOGIN") == "1" and not _LOCAL_SERVER:
    print("WARNING: DEV_SKIP_SDK_LOGIN ignored: DB_SERVER is not a local server.")
elif DEV_SKIP_SDK_LOGIN:
    print("WARNING: DEV_SKIP_SDK_LOGIN is ON: logins are NOT password-checked (dev only).")
