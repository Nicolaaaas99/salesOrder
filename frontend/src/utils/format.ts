const numberFmt = new Intl.NumberFormat("en-ZA", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export const fmtNumber = (n: number) => numberFmt.format(n);
export const fmtCurrency = (n: number) => `R ${numberFmt.format(n)}`;

const qtyFmt = new Intl.NumberFormat("en-ZA", { maximumFractionDigits: 4 });
/** A quantity: whole numbers without decimals ("20"), a part quantity with
 *  only the decimals it has ("2,5") — 2026-12-14, order quantities are
 *  nearly always whole. */
export const fmtQty = (n: number) => qtyFmt.format(n);

/** Pull a user-friendly message out of an axios error. Handles FastAPI's
 *  shape where 422 responses carry `detail` as an array of validator-error
 *  objects — otherwise we end up rendering "[object Object]". */
export function extractErrorMsg(err: any, fallback = "Unknown error"): string {
  const detail = err?.response?.data?.detail;
  if (typeof detail === "string" && detail) return detail;
  if (Array.isArray(detail) && detail.length > 0) {
    return detail
      .map((d) => {
        const loc = Array.isArray(d?.loc)
          ? d.loc.filter((p: any) => p !== "body").join(".")
          : "";
        const msg = d?.msg ?? "invalid value";
        return loc ? `${loc}: ${msg}` : msg;
      })
      .join("; ");
  }
  // No message from the server (a crash, the server not running): the
  // screen's own short text, never "Request failed with status code 500".
  const status = err?.response?.status;
  if (status >= 500) return `${fallback}. Try again in a moment.`;
  if (!err?.response && err?.message === "Network Error") return `${fallback}: the server isn't answering.`;
  if (err?.message && !/^Request failed with status code/.test(err.message)) return String(err.message);
  return fallback;
}
