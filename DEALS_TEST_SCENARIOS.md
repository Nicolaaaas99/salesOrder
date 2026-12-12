# Volume Discount Contracts: Test Scenarios

Work through these on **dev**, in order, **after** [PRICING_TEST_SCENARIOS.md](PRICING_TEST_SCENARIOS.md).

- **App** = what this app should show.
- **Evolution** = what to open in Evolution and check.
- **T** = the day you start. Deals can't start in the past, so most scenarios start at T+3.

---

## The Test Data (Same as the Pricing File)

**Customers.** All are on DC Makhado: capture from 01.HOF_MAK. None has its own contract yet; the first deal load creates them.

| Code | Customer | Price list | Group (group contract) |
|---|---|---|---|
| **SHO24D** | SHOPRITE Thohoyandou | Shoprite | SHOPRITE 01A (#509, no lines) |
| **SHO23D** | SHOPRITE Sibasa | Shoprite | SHOPRITE 01A |
| **BOX020** | BOXER Thohoyandou 2 | Boxer | **BOXER GROUP 67** (#368, only expired lines) |
| **BOX005** | BOXER Thohoyandou | Boxer | BOXER GROUP 67 |

**Products.** None has a deal today.

| Code | Product | VAT | Pack | Shoprite list | Boxer list |
|---|---|---|---|---|---|
| **120** | Drink Yog Strawberry 500 ML | 15% | 10 | 13.49* | 14.94* |
| **305** | FOE Apple Juice 100% 3 L | 15% | 6 | 29.99* | 32.90* |
| **003** | Milk Fresh 1 L | **0%** | 7 | 18.75* | 17.00* |
| **012** | Maas 1 L | **0%** | 10 | 19.70* | 19.95* |
| **020** | FOE Guava 20% Nectar 2 L | 15% | 6 | 26.39 | 29.79 |

\* If you ran the pricing file without resetting it, the list prices are the ones it left. The **deal** prices below don't depend on them.

**Undo everything afterwards:** `backend/sql/diagnostics/reset_deal_test_data.sql` (`@Go = 0` to preview, then `@Go = 1`). It puts back every deal line the app added, ended, moved or removed in Evolution, and removes the contracts it created.

---

## Coverage: Every Risk Area and Where It's Tested

| Risk area | Scenarios |
|---|---|
| The app's contracts match Evolution | 1 |
| One load into many customers; contracts created on approval | 2 |
| **Dates:** first and last day included, the day after; which date Evolution uses | 2 |
| **VAT:** deals typed **incl and excl**, on **15% and 0%** products, **unit and pack** prices, rounding down | 2, 3 |
| Inclusive and exclusive orders keyed in Evolution | 3 |
| **Who wins:** customer deal beats group deal | 4 |
| **Writing to Evolution:** a promo inside a deal (split), a long deal over several (remove) | 5, 6 |
| A deal against a scheduled **price batch** | 7 |
| Approval: drafter, approver changes, send back | 8 |
| Ending deals: running, future, starting today | 9 |
| A contract on hold | 10 |
| Bulk loading: paste, fill down, % off list, copy, set dates | 11 |
| Overlaps made in Evolution | 12 |
| Late approval | 13 |
| Imported POs on deal prices | 14 |
| **Editing a contract's deals:** edit price or dates, stop early, delete from contract | 15 |
| **Price Alerts:** open and invoiced orders not at the deal price (price claims) | 16 |

---

## 1. Browse Contracts: Same as Evolution?

**App:** Pricing → **Volume Discount Contracts** → Contracts.
- [ ] Untick "With current or future deals only". Search "67": **BOXER GROUP**, contract #368, 194 lines, 0 active.
- [ ] Open it → Expired: the old Boxer deals, with dates, prices and Inclusive/Exclusive.
- [ ] Search "SHO24D": nothing. It has no contract yet.

**Evolution:** open the Boxer Group volume discount contract.
- [ ] Spot-check 3 lines by their Line # (the app's grey column): same dates, prices and incl/excl.

---

## 2. First Deal Load: Two Customers, Unit and Pack, 15% and 0%

**App:** New Deal:
- Description **"Deals 1"**
- Add **SHO24D** and **BOX020**
- From **T+3** to **T+10**, **Incl VAT**
- Create and Add Deals

Type:

| Product | Type | Expect "Unit Price" |
|---|---|---|
| 120 (15%) | unit **11.99** | 11.99000 incl |
| 305 (15%) | **PACK 170.00** | **28.33333** incl (rounded down) |
| 003 (0%) | unit **17.00** | 17.00000 incl |

- [ ] vs List and GP fill in.
- [ ] Click **BOX020** in "Loads into": the List and Current Deal columns switch to the Boxer list.
- [ ] Save → **Approve**
  - [ ] Preview: both customers say **"new contract will be created"**, each with "Add …" for 120, 305 and 003.
  - [ ] Approve. The notification says **"Written to Evolution: 8 changes (2 contract new, 6 add)"**. The load shows a table of what was written.

**Evolution:** SHO24D and BOX020 each now have a contract, named after the customer, with:

| Product | Dates | Price | Incl/Excl |
|---|---|---|---|
| 120 | T+3 – T+10 | 11.99 | Inclusive |
| 305 | T+3 – T+10 | **28.33333** | Inclusive |
| 003 | T+3 – T+10 | 17.00 | Inclusive |

- [ ] Both contracts match the table.

**App,** Order Entry for SHO24D with 120. Change only the delivery date:

| Delivery | Expect |
|---|---|
| T+2 | the Shoprite list price |
| **T+3** | **11.99** (first day included) |
| **T+10** | **11.99** (last day included) |
| **T+11** | the list price again |

- [ ] The table matches. The source shows "Customer Deal" on T+3 to T+10.
- [ ] **305** × 6 on T+5 = **R170.00**. **003** × 7 on T+5 = **R119.00** (0%: no VAT).

**Evolution:** key an inclusive order for SHO24D with 120, **order date T+5**, delivery T+5.
- [ ] 11.99.

**Which date does Evolution use?**
1. On a new order set the **order date T+2** and the **delivery date T+5**. Note the price.
2. Then try order date T+5 and delivery T+2. Note the price.

**Tell me which date Evolution follows.** The app uses the **delivery** date.

---

## 3. Deals Typed Excl, and Rounding

**App:** New Deal **"Deals 2"** for **SHO23D**, T+3 to T+10. Set **Excl VAT**, then type:

| Product | Type (excl) | Unit Price | App incl on an order |
|---|---|---|---|
| 012 (0%) | unit **18.50** | 18.50 excl | **18.50** (no VAT) |
| 020 (15%) | unit **22.00** | 22.00 excl | **25.30** |
| 305 (15%) | **PACK 168.00** | **28.00** excl | **32.20** |

Then switch the load to **Incl VAT**.
- [ ] The three lines keep "excl". New lines would be incl.

Approve.

**Evolution:** SHO23D's new contract.
- [ ] 012 18.50, 020 22.00 and 305 28.00, all **Exclusive**.

**App,** Order Entry for SHO23D, delivery T+5:
- [ ] 012 18.50, 020 **25.30**, 305 **32.20** (6 = R193.20).

**Evolution, T+5:**
- [ ] **Inclusive** order for SHO23D: 020 25.30, 305 32.20.
- [ ] **Exclusive** order: 020 excl 22.00, 305 excl 28.00, 012 18.50 with no VAT.

**Rounding:** New Deal **"Deals 3"** for **BOX005**, T+3 to T+10, Excl VAT: 020 unit **21.73913**. Approve.
- [ ] **App:** BOX005 020 on T+5 = **24.99999** (rounded down).
- [ ] **Evolution:** an inclusive order for BOX005, 020 on T+5. **Tell me: 24.99999 or 25.00?**

---

## 4. Customer Deal Beats Group Deal

**App:** New Deal **"Deals 4"** for the group **BOXER GROUP (67)**, T+3 to T+10, Incl:
- 120 unit **13.99**
- 012 unit **19.50**

- [ ] The grid compares with the Boxer list.
- [ ] Preview: contract **#368**, two Adds.
- [ ] Approve.

**App,** Order Entry on T+5:

| Customer | 120 | 012 | Why |
|---|---|---|---|
| **BOX005** | **13.99** (Group Deal) | **19.50** (Group Deal) | group only |
| **BOX020** | **11.99** (Customer Deal) | **19.50** (Group Deal) | its own 120 deal wins; no own 012 deal |

- [ ] The table matches.
- [ ] **Evolution:** inclusive orders for BOX005 and BOX020 on T+5 give the same prices.

---

## 5. A Promo Inside a Deal (Split)

SHO24D has 120 11.99 from T+3 to T+10 (scenario 2).

**App:** New Deal **"Promo 1"** for SHO24D: 120 unit **10.99**, **T+5 to T+6**. Approve

The preview for 120 should say:
- [ ] "End the existing 11.99 (T+3 – T+10) on **T+4**"
- [ ] "Add 10.99 **T+5 – T+6**"
- [ ] "Carry on the existing 11.99 **T+7 – T+10**"

Approve.

**Evolution:** SHO24D 120 now has **three** lines: 11.99 (T+3 to T+4), 10.99 (T+5 to T+6) and 11.99 (T+7 to T+10).
- [ ] The three lines match.

**App,** Order Entry for SHO24D:
- [ ] T+4 → 11.99
- [ ] **T+5 → 10.99**
- [ ] T+6 → 10.99
- [ ] **T+7 → 11.99**

---

## 6. A Long Deal over Several (Remove)

**App:** New Deal **"Long 1"** for SHO24D: 120 unit **9.99**, **T+2 to T+12**. Approve
- [ ] The preview **removes** all three 120 lines from scenario 5 and adds 9.99 from T+2 to T+12.
- [ ] Approve.

**Evolution:** SHO24D 120 has **one** line: 9.99, T+2 to T+12.
- [ ] 305 and 003 are untouched.

**App:**
- [ ] SHO24D 120 on T+2, T+5 and T+12 → 9.99. T+13 → list price.

---

## 7. A Deal Against a Price Batch

SHO24D has 003 17.00 from T+3 to T+10 (scenario 2).

**App:** price batch on **Shoprite**: 003 unit **20.00**, effective **T+5**. Approve; it's scheduled.

**App,** Order Entry for SHO24D with 003:

| Delivery | Expect |
|---|---|
| T+4 | 17.00 (deal) |
| T+8 | **17.00** (a deal beats the price batch) |
| **T+11** | **20.00** (deal over; batch since T+5) |

- [ ] The table matches.
- [ ] **SHO23D** (no 003 deal) on T+8 → **20.00**.
- [ ] Cancel the price batch.

---

## 8. Approval (Drafter + Approver)

**Setup:** Users & Roles → Access → Douglas: tick **"Volume discount contracts: draft"** only.

**As Douglas:** New Deal for **SHO23D**, 003 unit 16.50, T+3 to T+10 → Send for Approval.
- [ ] No Approve button.
- [ ] Can't change it while it waits. Take Back to Draft works. Send it again.

**As admin:** the Pricing tab and the Volume Discount Contracts card show 1.
- [ ] Open it, change 003 to **16.75**, Save Changes. The line shows **"approver changed · was 16.50"**.
- [ ] **Send Back** with a reason.

**As Douglas:**
- [ ] The reason shows in red, and there's a badge.
- [ ] Send it again.

**As admin:** Approve.
- [ ] History shows every step.
- [ ] **Evolution:** SHO23D has 003 16.75.

---

## 9. Ending Deals

**Running deal (needs two days):**
1. **Day 1:** New Deal for **SHO23D**: 120 unit 12.50, **From T (today)** to T+20. Approve.
   - [ ] **App:** SHO23D 120 today = 12.50.
2. **Day 2:** open SHO23D's contract → tick the 120 line → **Edit 1 ticked** → **Stop early** → last day **yesterday** (it stops today) → **Create Draft**, then approve.
   - [ ] The preview says "End the existing … on [yesterday]".
   - [ ] **Evolution:** that line's expiry = yesterday (day 1).
   - [ ] **App:** SHO23D 120 today = the list price.

**Future deal:** SHO23D's contract → tick 012 (T+3 to T+10) → **Edit 1 ticked** → **Delete from contract** → **Create Draft** → approve.
- [ ] The preview says **Remove**.
- [ ] **Evolution:** the line is gone.

**Starts today:** End a deal that starts today, on yesterday.
- [ ] Removed.

---

## 10. Contract on Hold

**App:** open SHO24D's contract → Edit name / on hold / description → tick **Contract on hold** → Save to Evolution.
- [ ] "ON HOLD" shows in red.
- [ ] "Changes made from this app" lists the change.
- [ ] **App:** SHO24D 120 on T+5 → **list price**. The app ignores contracts on hold.

**Evolution:**
- [ ] The contract shows Contract On Hold ticked.
- [ ] Key an order for SHO24D with 120 on T+5. **Tell me: does Evolution charge the deal or the list price?**

**App:** New Deal for SHO24D (any product).
- [ ] The Approve preview warns **"ON HOLD: these deals are written but don't apply"**. Cancel instead of approving.

Take the contract off hold.
- [ ] **App:** the deal applies again.

---

## 11. Loading Faster

**App:** New Deal for **SHO23D**, T+3 to T+10. It's a draft you'll delete, so it doesn't clash with SHO23D's deals.

**Paste from Excel** (Unit prices). Paste this, replacing the dates with T+4 / T+6 in dd/mm/yyyy:
```
120	11.49
305	28.00
003	16.50	dd/mm/yyyy	dd/mm/yyyy
999	1.00
```
- [ ] "3 lines matched; codes not found: 999".
- [ ] After Use, only those 3 show, and 003 (003) has its own From/To.

**Fill down:** clear the search. Click the New Deal cell of the first item and paste a single column of 3 prices.
- [ ] The prices fill down the next 3 visible rows.

**% Off List:** tick 120 and 305 → % Off List → **10**%, round down to the cent.
- [ ] Each becomes the Shoprite list price less 10%.

**Set Dates:** tick 305 → Set Dates T+13 to T+14.
- [ ] Its From/To change.

**Copy from a Contract:** pick **BOX020**.
- [ ] Its deals (120, 305, 003) are copied at their prices.

Delete this draft.

---

## 12. Overlaps Made in Evolution (Optional)

**Evolution:** in **SHO23D**'s contract, add **two** lines for 020 by hand, both T+15 to T+20, at **20.00** and **21.00** (incl).

Key an order for SHO23D, 020, on T+16.
- [ ] **Which price does Evolution charge?**

**App:**
- [x] Evolution charges the **first** line added (20.00) (checked 2026-12-07).
- [x] The app takes the **newest** line (21.00). Kept on purpose: the last one loaded should win. Our own deal loads never leave overlaps, so this only happens with lines added by hand in Evolution.

Delete the two lines in Evolution.

---

## 13. Late Approval

1. **Day 1:** draft a load for SHO23D, 012 19.00, **From T** (today). Don't approve it.
2. **Day 2:** Approve
   - [ ] Refused: a deal can't start in the past.
3. Change the From date to today → approve.
   - [ ] Works.

---

## 14. Deals on Imported Orders

BOX020 has customer deals (120 11.99, 305 28.33333, 003 17.00, T+3 to T+10) and a group deal (012 19.50).

1. Import a **Boxer** PO for **BOX020** with delivery inside **T+3 to T+10**. It needs one of those products, priced on the PO **at the deal price**.
   - [ ] Not flagged.
2. A PO where that product is **R1.00 above** the deal.
   - [ ] Flagged. Charge the PO price in Price Review and Create.
3. Price Alerts → **PO vs Our Prices**: the product is "to fix", source **Customer Deal** (or Group Deal for 012).
4. Tick it → **Fix Our Price**.
   - [ ] A draft **deal load** is made for BOX020 (customer deal) or **BOXER GROUP** (group deal), at the PO price, from today to the deal's end.
5. Approve it under Deal Loads.
   - [ ] Reopen Price Alerts: the line is **Fixed**.

---

## 15. Editing a Contract's Deals

SHO24D has customer deals from scenario 2 (003 17.00, 120 9.99, 305 28.33333 around T+3 to T+10). Open **SHO24D's contract**, tick a deal → **Edit 1 ticked**. The dropdown has three options. Each makes a **draft** that's approved like any deal.

**Edit price or dates**
1. Tick **120** → **Edit price or dates** → **Create Draft**.
   - [ ] Chip **Edit deals**. Only 120 is shown, with its current price and its own dates. The Loads into dropdown can't add customers.
   - [ ] The header **Incl VAT / Excl VAT** switches the line between incl and excl.
2. Type **8.99** (leave the dates) → **Approve**.
   - [ ] The preview replaces the 120 deal with 8.99 on the same dates.
   - [ ] **App:** SHO24D 120 on every day of the deal = 8.99.
3. Tick **305** → **Edit price or dates** → **Create Draft** → set To = **T+12** (leave the price) → **Approve**.
   - [ ] **Evolution:** the 305 deal runs to T+12. **App:** SHO24D 305 on T+12 = 28.33333.

**Stop early**
1. Tick **003** → **Stop early** → Last day **T+5** → **Create Draft**.
   - [ ] Chip **Stop early**. The price columns show **—** and the amber **End deal** label; only the last day (To) can be changed. The header has **Last day** for every line.
2. Approve.
   - [ ] **App:** SHO24D 003 on T+5 = 17.00, on T+6 = the list price.

**Delete from contract**
1. Tick a deal that hasn't started → **Delete from contract** → **Create Draft**.
   - [ ] Chip **Delete from contract**, red **Remove** label, every other column **—**, nothing to change.
2. Approve.
   - [ ] The preview says **Remove the existing …**. **Evolution:** the line is gone.

**Checks**
- [ ] Tick an item with two deals (e.g. 003 in SHO23D) → **Edit price or dates**: the draft has a row for **each** ticked deal.
- [ ] **Several deals of one item** (one draft line per ticked deal, 2026-12-08): SHO24D 120 has 08 Dec, 09–10 Dec, 11–20 Dec, 21 Dec – 10 Jan. Tick 09–10 and 11–20 → **Stop early** on 08 Dec → the draft shows **two 120 rows**; the approve window removes exactly those two; 08 Dec and 21 Dec – 10 Jan stay.
- [ ] Same with **Delete from contract** and with **Edit price or dates** (type a new price on each 120 row: each deal gets its own price on its own dates).
- [ ] Tick a deal that already ends by the last day → the window lists it as "left as it is", the others are still in the draft.
- [ ] Only the **ticked** deal changes: SHO23D has three 003 deals (07–08, 09–18, 19 Dec). Tick the 07–08 one → **Stop early** on 07 Dec → the approve window shows **one** line (End the existing R16,89 … on 07 Dec); the 09–18 and 19 Dec deals stay.
- [ ] **+ Add lines** (next to the search) adds new items to the contract.

---

## 16. Deal Mistakes in Price Alerts

Price Alerts now also lists order lines **not at the deal price** for their delivery date (a deal beats the price list). They show a green **customer deal** or pink **group deal** label. Differences under half a cent are ignored (Evolution rounds 25.00 where the app has 24.99999). Orders are checked from the day the app first wrote a deal.

**Open order captured before the deal**
1. Capture an order for **SHO23D**, item **020**, delivery **T+4**, at the list price. Save it.
2. Load a deal for SHO23D, 020 unit **24.00**, T+3 to T+10 → approve.
3. Price Alerts → **Open orders**.
   - [ ] The order's 020 line is listed: charged the list price, right price **24.00**, label **customer deal**.
4. Open the order → **Update Prices** → save.
   - [ ] Refresh Price Alerts: the line is gone.

**A deal changed after the order**
1. Capture an order for **SHO24D**, item **120**, delivery inside its deal (it takes the deal price).
2. Change that deal's price (scenario 15, **Edit price or dates**) → approve.
   - [ ] **Open orders** lists the line at the new deal price.

**Group deal**
1. Capture an order for **BOX005** (BOXER GROUP 67) on an item with a group deal, at the wrong price (e.g. before the group deal is approved).
   - [ ] Listed with the pink **group deal** label.

**Invoiced**
1. Take an order from above that's still at the wrong price and process it to an invoice in Evolution.
2. Price Alerts → **Invoiced at the wrong price** (delivered in the last 90 days).
   - [ ] The line is listed with the deal label and the amount over / under charged.
3. Tick it → mark **credited** (credit note number) or **closed** (reason).
   - [ ] It drops off the list (shows again with "Show dealt with").

**No false alarms** (BOX005 deals on 2026-12-08: 003 customer deal 16.995, 08–10 Dec; 305 customer deal 28.33333, 09–18 Dec; 049 group deal 33.13099, 08–18 Dec)
- [ ] **Exact deal price:** capture an order in the app for BOX005, item **003**, delivery 09 or 10 Dec. The app prices it 16.995. Save → Price Alerts → Refresh: **not** listed.
- [ ] **Evolution's rounding:** key an inclusive order **in Evolution** for BOX005, item **305**, delivery inside 09–18 Dec. Evolution shows **28.33** (the app's deal is 28.33333, 0.00333 apart, under half a cent): **not** listed. Same for 049 at **33.13** (0.00099 apart).
- [ ] **The limit works:** change that 305 line to **28.34** in Evolution (0.00667 apart) → Refresh: **listed**, Expected 28.33333. Change it back afterwards.

**Existing data (restored backup)**
- [ ] The 04 Dec 2026 invoices for items **610 / 613** (group deal 3.55 running 11 Nov – 17 Jan, charged 4.11, e.g. SHO723 / 01.HOFINV839049) are **not** listed. Deal checks start on the day the app first wrote a deal (07 Dec 2026 on this database), so older invoices are left out on purpose. On the live server, they start on the day deals go live.

---

## 17. Go-Live Check: Deals Written as Loaded

After scenarios 2 and 3 (deals loaded incl and excl):

1. Run `backend/sql/diagnostics/check_pricing_golive.sql` (read-only).
   - [ ] Section 6, **Deals: Evolution now = what the app wrote**: **PASS** for **loaded INCL** and for **loaded EXCL**, every line **OK**.
2. In Evolution, change one of the scenario 3 deal prices by hand (e.g. 020 from 22.00 to 22.01), then run the check again.
   - [ ] **WARN**, and D6 lists that line as **PRICE DIFFERENT NOW**. Change it back: **PASS** again.
3. A pack price typed excl: New Deal for **SHO23D**, Excl VAT, item **120**, **PACK 100.00** (a pack of 10 → 10.00 excl), approve.
   - [ ] Evolution: the deal line is **Exclusive**, price **10.00000**. An order in the app charges **11.50** incl.

---

## 18. Deal Editor Keys, Search And Print

1. New Deal for **BOX005**. Type a price on a line, press **Arrow Down** / **Arrow Up**.
   - [ ] The cursor moves to the price box on the line below / above; nothing typed changes.
   - [ ] In a **From** or **To** date box, Arrow Down / Up moves to the same date column on the next line (it doesn't change the date).
2. Type **juice** in the search box.
   - [ ] Only juice lines, with **"N of M lines"**. Lines hidden by the search keep their prices and are saved.
3. Open BOX005's contract → **Print** (with Incl, then Excl).
   - [ ] A PDF with the company, the contract, "Customer: BOX005", printed on / by on every page; running and future deals by category; an excl deal shows its incl as the app charges it (e.g. 28,33333 excl → 32,58332 incl).

---

### When You're Done

1. Run `reset_deal_test_data.sql` with `@Go = 1`. It undoes every deal change the app made in Evolution and deletes the loads.
2. It does **not** undo contract name / on hold / description edits. SHO24D's contract is removed anyway, because the app created it.
3. Delete any lines you added by hand in scenario 12.

**Send me your answers to:**
1. Which date Evolution uses for deals (scenario 2).
2. 24.99999 or 25.00 (scenario 3).
3. Does Evolution ignore a contract on hold (scenario 10).
4. Which price wins for overlapping lines (scenario 12).
5. ROO040's contract, item 342, effective 28/08/2025: R17.90 or 17.9%?
