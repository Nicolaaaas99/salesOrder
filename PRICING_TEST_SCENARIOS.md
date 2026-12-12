# Pricing Test Scenarios: Price Batches + Price Alerts

Work through these on **dev**, in order. Each scenario builds on the one before.

- **App** = what this app should show.
- **Evolution** = what to open in Evolution and check.
- **T** = the day you start. T+2 = two days later, and so on.

Volume discount contracts have their own file: [DEALS_TEST_SCENARIOS.md](DEALS_TEST_SCENARIOS.md). Do this file first.

---

## The Test Data (Use These Everywhere)

**Price lists:** **Shoprite** and **Boxer**. **Delivered** is used only for the 0% customer in scenario 9.

**Customers.** All are on DC Makhado, so you capture from **01.HOF_MAK**, your warehouse. None has its own deal contract.

| Code | Customer | Price list | Group |
|---|---|---|---|
| **SHO24D** | SHOPRITE Thohoyandou | Shoprite | SHOPRITE (01A) |
| **SHO23D** | SHOPRITE Sibasa | Shoprite | SHOPRITE (01A) |
| **BOX020** | BOXER Thohoyandou 2 | Boxer | BOXER GROUP (67) |
| **BOX005** | BOXER Thohoyandou | Boxer | BOXER GROUP (67) |
| **ZBF01D** | ZB Feeds: the only customer on a **0% tax type** | Delivered | — |

**Products.** None has a deal for any customer today. Prices are incl VAT, as on dev on 2 Dec 2026.

| Code | Product | VAT | Pack | Shoprite now | Boxer now |
|---|---|---|---|---|---|
| **120** | Drink Yog Strawberry 500 ML | **15%** | 10 | 13.49 | 14.94 |
| **305** | FOE Apple Juice 100% 3 L | **15%** | 6 | 29.99 | 32.90 |
| **003** | Milk Fresh 1 L | **0%** | 7 | 18.75 | 17.00 |
| **012** | Maas 1 L | **0%** | 10 | 19.70 | 19.95 |

**Only for the Price Alerts scenarios** (Shoprite list):

| Code | Product | Used for |
|---|---|---|
| 020 | FOE Guava 20% Nectar 2 L (26.39) | Warehouse Prices: a different price in 01.HOF_POL |
| 124 | Drink Yog Banana 500 ML (13.49) | Warehouse Prices: a 0 price in 01.HOF_MAK |
| 122 | Drink Yog Apricot 500 ML (13.49) | Broken Price-List Rows |

**SQL to see a product's prices** (change the code / list as needed). Run it whenever a step says "Evolution: price list":
```sql
SELECT N.cName AS List, W.Code AS Whse, P.fInclPrice AS Incl, P.fExclPrice AS Excl
FROM [BA_00_LPD_CON].dbo._etblPriceListPrices P
JOIN [BA_00_LPD_CON].dbo.StkItem S           ON S.StockLink = P.iStockID
JOIN [BA_00_LPD_CON].dbo._etblPriceListName N ON N.IDPriceListName = P.iPriceListNameID
JOIN [BA_00_LPD_CON].dbo.WhseMst W           ON W.WhseLink = P.iWarehouseID
WHERE S.Code IN ('120','305','003','012') AND N.cName IN ('Shoprite','Boxer')
ORDER BY S.Code, N.cName, W.Code;
```

---

## Coverage: Every Risk Area and Where It's Tested

| Risk area | Scenarios |
|---|---|
| A future price is charged by **delivery date**, before Evolution has it | 1, 2, 6 |
| **VAT:** 15% (120, 305) and 0% (003, 012); **unit and pack** prices; excl rounded down to 5 decimals | 1, 2, 4 |
| **Two price lists in one batch** (Shoprite + Boxer) | 1, 4 |
| **Inclusive and exclusive orders** keyed in Evolution (two-thirds of them are exclusive) | 3, 4 |
| Every way an order gets prices: Order Entry, Order Import, Order Assistant, drafts, templates, editing, changing customer, switching warehouse | 2, 8 |
| Applying: today at once, overnight / on start-up, **only the warehouses the item is stocked in** | 4, 7 |
| Two price changes for one item: the **date ladder**; the **latest wins** | 6, 7 |
| Taking back / cancelling a batch after orders used its price | 4, 14 |
| Open Orders alert (inclusive and exclusive), no false alarms after applying | 3, 4 |
| Invoiced alert: over / under, credited / closed / reopened, **partly processed** | 5 |
| A customer on a **0% tax type** | 9 |
| Warehouse Prices | 10 |
| PO vs Our Prices | 11 |
| Broken Price-List Rows | 12 |
| Approval and access rights | 13 |
| Guard rails | 14 |
| **Rounding on large quantities** (pack → unit, inclusive vs exclusive VAT) | 15 |
| **Two batches pricing the same item:** the dot in the batch grid and the warning on Send / Approve | 16 |
| Prices **typed excl** VAT | 17 |
| **Go-live check:** incl and excl land exactly in Evolution and on orders (`check_pricing_golive.sql`) | 18 |

---

## 0. Set Up

1. In SSMS on the dev server, run `backend/sql/diagnostics/reset_pricing_test_data.sql`. Run it as it is first (`@Go = 0`) to preview, then with `@Go = 1`.
2. Restart the backend and refresh the browser.
3. Run the SQL above.
   - [ ] The Shoprite and Boxer prices match the products table in 01.HOF_MAK and 01.HOF_POL.

**While the SDK registration is expired** (you log in without a password check): steps where the **app saves an order** won't work until it's renewed. These are 2 (SO-1), 3 and 4 (editing an order from an alert) and 8. Do everything else, and come back to those. Orders you key in Evolution yourself are fine.

---

## 1. One Batch, Two Price Lists, 15% and 0%, Unit and Pack

**App:** Pricing → Price Batches → New price batch:
- Description **"Test 1"**
- Effective **T+2**
- Price lists **Shoprite** and **Boxer**

Each price list has an **As** column with a **U | P** switch on every line (unit or pack price for that list), and a **U | P** switch in the list's heading that sets the whole list.

Set each line's switch **first**, then type the price in **New**:

| Product | Shoprite: As / New | Boxer: As / New |
|---|---|---|
| 120 (15%) | **U** 12.99 | **U** 14.49 |
| 305 (15%) | **P** 185.00 | **P** 200.00 |
| 003 (0%) | **P** 135.00 | **U** 17.50 |
| 012 (0%) | **U** 20.25 | **P** 205.00 |

- [ ] **Gives** shows the other way round. For a pack price it's the unit price (pack ÷ pack size, rounded **down** to 5 decimals); for a unit price it's what a pack costs:

  | Product | Shoprite gives | Boxer gives |
  |---|---|---|
  | 120 | pack 129.90 | pack 144.90 |
  | 305 | unit **30.83333** | unit **33.33333** |
  | 003 | unit **19.28571** | pack 122.50 |
  | 012 | pack 202.50 | unit **20.50000** |

- [ ] **Current** follows each cell's switch. For example, 003 shows Shoprite as a pack price (131.25) and Boxer as a unit price (17.00).
- [ ] **Cost** follows the line:
  - 120 (U on both lists) → the unit cost.
  - 305 (P on both) → the pack cost.
  - 003 and 012 (mixed) → **two tidy lines**: "unit …" and "pack …".
- [ ] **Switch one cell:** click 003's Shoprite switch to **U**.
  - New becomes **19.28571** (the same price, as a unit).
  - Boxer doesn't change.
  - Click **P** again: **134.99997** (19.28571 × 7, R135.00 on an order).
- [ ] **Switch a whole list:** click **U** in Boxer's heading. Every Boxer cell becomes unit: 012 shows 20.5, 305 shows 33.33333.
  - Click **P** in Boxer's heading: 003 shows 122.5.
  - Then set the cells back as in the table: Boxer 120 U, 003 U, 305 P, 012 P.
- [ ] **Fill down:** copy three prices from Excel, one under the other. Click the first item's **New** under Shoprite and paste.
  - They fill down that column. Each cell keeps its own U / P.
  - Clear them again.
- [ ] **Tab:** in 120's Shoprite **New**, press Tab: you're in 120's **Boxer New**.
  - Tab again: 305's **Shoprite New** (the next line).
  - **Shift+Tab** goes back.
  - Enter / ↓ go down the same column.
- [ ] **Undo a paste in the wrong list:** copy two prices from Excel. Click 120's **Boxer** New box (meant for Shoprite) and paste.
  - A green pop-up at the **top middle** says they were pasted into Boxer, with **Undo**.
  - Click **Undo**: Boxer is back to what it was.
  - The **Undo** button in the toolbar does the same, and shows what it will undo, e.g. "(paste into Boxer)". You can undo several steps, newest first.
  - It also undoes **% Change**, clearing prices, and switching a whole list's U / P in its heading.
  - **Ctrl+Z** does the same as Undo.
  - Type a price in a New box, then press Ctrl+Z: the box goes back to what it was before you typed in it.
  - In the Description field, Ctrl+Z still undoes your typing there, as normal.
- [ ] **Save**, then reopen the batch. Every cell keeps its U / P and price.
- [ ] **Paste From Excel:** paste `012	205.00` into **Boxer** as **pack**.
  - Only Boxer's cells are set to pack.
  - Shoprite's 012 stays **U 20.25**.
- [ ] Δ% and GP% show on every line.
- [ ] **GP%** is one number per cell, with "was …" under it once a new price is typed. Nothing spills into the next price list.
  - A small **amber dot** means the GP on the 01.HOF_POL cost is different.
  - **Click** a GP: a small pop-up shows the GP at the new price, the current price and on the 01.HOF_POL cost. Close it with its **x** (top right), a click elsewhere, or Esc. Hovering shows nothing.
- [ ] Save, then **Approve & Schedule**. Status: scheduled, effective T+2.

**Evolution:** run the SQL.
- [ ] Nothing has changed yet.

---

## 2. Prices Follow the Delivery Date

**App, Order Entry:** new order for **SHO24D**, delivery **T+1**. Add 120, 305, 003, 012.
- [ ] **Current** Shoprite prices: 13.49 / 29.99 / 18.75 / 19.70.

Change the delivery date to **T+2**.
- [ ] All four re-price at once to **12.99 / 30.83333 / 19.28571 / 20.25**, flagged as scheduled prices.

Change back to T+1 (old prices), then to T+2 again.

**Save SO-1** with one pack of each: 120 10, 305 6, 003 7, 012 10.

| Line | Unit incl | Line incl |
|---|---|---|
| 120 | 12.99 | **129.90** |
| 305 | 30.83333 | **185.00** |
| 003 | 19.28571 | **135.00** |
| 012 | 20.25 | **202.50** |
| **Total** | | **652.40** |

**Evolution:** open SO-1.
- [ ] Delivery T+2.
- [ ] The unit prices and line totals in the table match exactly.
- [ ] If 305 shows 30.83 or a total of 185.02, the branch "selling price decimals" isn't 5. Tell me.

**Order Assistant:** log out, and log in with session date **T+2**. Open **BOX020**.
- [ ] 120 14.49, 305 33.33333, 003 17.50, 012 20.50: the Boxer prices from Test 1.
- [ ] Log in again with session date **T+1**: the current Boxer prices.

**Order Import:** import a **Boxer** PO PDF for any Boxer store that has one of the four products.
- [ ] Delivery T+2 → our price is the Test 1 Boxer price.
- [ ] Change the delivery to T+1 → the current price. The lines re-check by themselves.
- [ ] Don't create the order.

---

## 3. Orders Keyed in Evolution Before the Price Is Applied (Open Orders)

**Evolution:**
- **SO-2:** an **inclusive** order for **SHO23D**: 120 × 10, delivery **T+2**. Evolution charges the old 13.49.
- **SO-3:** an **exclusive** order for **BOX005**: 305 × 6, delivery **T+2**. Evolution charges excl **28.6087**: the old incl 32.90 ÷ 1.15. Evolution works an exclusive price out from the incl, not from the stored excl of 28.60.

**App:** Price Alerts → Open Orders, then Refresh.
- [ ] **SO-2** listed: charged 13.49, right **12.99**, **R5.00 over** (10 × 0.50).
- [ ] **SO-3** listed and compared **excl**: charged **28.6087**, right **28.98550**, about **R2.26 under** (6 × 0.3768).
- [ ] **SO-1** is not listed: it already has the right prices.

**Fix SO-2 from the alert (Edit):**
- [ ] The order opens with its **own dates**: delivery **T+2**, not your session date.
- [ ] An amber bar says **"1 line isn't on the right price for [T+2]"**, showing (120: 13.49 → 12.99, incl).
- [ ] Nothing has changed yet: the 120 line still shows 13.49.
- [ ] Click **Update Prices**. 120 becomes **12.99** and the bar goes.
- [ ] Save.

- [ ] **Evolution:** SO-2's 120 = 12.99.
- [ ] **App:** Refresh: SO-2 is gone.
- Leave SO-3 for scenario 4.

---

## 4. Take the Batch Back, Then Apply It Today

**App:** open Test 1 → **Unschedule** (back to draft).
- [ ] Open Orders now lists **SO-1** and **SO-2**: they took a price from a batch that's no longer scheduled, and Evolution still has the old price.

Change the effective date to **T** (today), then Approve & Schedule.
- [ ] The notification says scheduled and applied, with the number of warehouse rows.

**Evolution:** run the SQL.

| List | Product | Incl | Excl |
|---|---|---|---|
| Shoprite | 120 | 12.99 | **11.29565** |
| Shoprite | 305 | 30.83333 | **26.81159** |
| Shoprite | 003 | 19.28571 | 19.28571 |
| Shoprite | 012 | 20.25 | 20.25 |
| Boxer | 120 | 14.49 | **12.60** |
| Boxer | 305 | 33.33333 | **28.98550** |
| Boxer | 003 | 17.50 | 17.50 |
| Boxer | 012 | 20.50 | 20.50 |

- [ ] The same values in **every warehouse the product is stocked in**: 01.HOF_MAK, 01.HOF_POL, 01.HOF, 01.HOF_MOK, 09.LED, …
- [ ] Shoprite 120 in **01.HOF_ROS** is still **12.59**. 120 isn't stocked there, so its row is left alone.

**Evolution, new orders** (no alerts expected):
- [ ] **Inclusive** for SHO23D: 305 × 6 → unit 30.83333, line **R185.00**.
- [ ] **Exclusive** for BOX005: 120 × 10 → unit excl **12.60**, line excl 126.00 + VAT 18.90 = **R144.90**.
- [ ] **Exclusive** for BOX005: 305 × 6 → excl 28.98550, total about **R200.00**. Note it if it's 1c off.

**App:** Open Orders, Refresh.
- [ ] SO-1 and SO-2 are gone.
- [ ] The three new orders are **not** listed.
- [ ] **SO-3** is still listed (excl 28.6087 against 28.98550). Edit it from the alert:
  - It opens with delivery T+2 and stays **Exclusive**.
  - The bar shows **305 28.6087 → 28.9855**.
  - Click **Update Prices** and save. **Evolution:** 305 excl = 28.98550. **App:** Refresh: SO-3 is gone.

---

## 5. Invoiced at the Wrong Price, and a Partly Processed Order

**App:** batch **"Test 2"**: Shoprite, 120 unit **12.49**, effective **T+1**. Approve; it's scheduled.

**Evolution:**
- **INV-1:** inclusive order for **SHO23D**, 120 × 10, delivery **T+1**. It charges today's 12.99. Process and invoice **all 10**.
- **INV-2:** inclusive order for **SHO24D**, 120 × 10, delivery **T+1**. Process **only 6**.

**App:** Price Alerts → Invoiced, then Refresh.
- [ ] **INV-1:** qty 10, right 12.49, **R5.00 over**.
- [ ] **INV-2:** **qty 6**, **R3.00 over**. It's listed once, not twice.
- [ ] Raise a credit note in Evolution for INV-1, then **Mark credited** with its number. The line disappears; "Show closed" shows it.
- [ ] **Close** INV-2 with a reason, then **Reopen** it.
- [ ] The **4** still open on INV-2 are **not** under Open Orders. That's your earlier rule: partly processed orders are left out.

---

## 6. Two Price Changes for One Item: the Date Ladder

Test 2 (120 Shoprite 12.49 from T+1) is still scheduled.

**App:** batch **"Test 3"**: Shoprite, 120 unit **11.99**, effective **T+4**. Approve.

**App:** Order Entry for SHO24D with 120. Change only the delivery date:

| Delivery | Expect | Why |
|---|---|---|
| T | 12.99 | applied in scenario 4 |
| **T+1** | **12.49** | Test 2 starts |
| T+3 | 12.49 | |
| **T+4** | **11.99** | Test 3 starts |
| T+6 | 11.99 | |

- [ ] The table above matches.
- [ ] **Order Assistant** for SHO24D: session date **T+3** → 12.49; session **T+5** → 11.99.
- [ ] Open Test 3 → **Cancel**. Delivery T+5 now gives **12.49**.

---

## 7. The Next Day: Applying Overnight (Needs Two Days)

Dev has no overnight SQL job. Due prices are written when the **backend starts**, or with **Apply now** on Price Batches.

**Day 1 (T):**
1. Batch **"Test 4"**: Shoprite, 012 unit **20.75**, effective **T+1**. Approve.
2. Batch **"Test 5"**: Shoprite, 012 unit **20.95**, effective **T+1**. Approve it **after** Test 4.

Test 2 (120 12.49, from T+1) is also due tomorrow.

**Day 2 (T+1):** open Price Batches **before** restarting the backend.
- [ ] A warning: changes that should already be in Evolution. Test 2, 4 and 5 show **overdue**.

Then restart the backend, or click **Apply now**.
- [ ] Test 2: applied.
- [ ] Test 5: applied.
- [ ] Test 4: applied, but its 012 line says **"replaced"** by Test 5.
- [ ] **Evolution,** Shoprite: 012 **20.95** (not 20.75); 120 **12.49** / excl **10.86086**.

---

## 8. Every Way an Order Gets Its Prices

**Setup:** batch **"Test 6"**: Shoprite, 305 **pack 190.00** (unit **31.66666**), effective **T+2**. Don't approve it yet.

- [ ] **a. Draft:**
  1. Order Entry for SHO24D with 305, delivery T+2. It's the current Shoprite price. **Save as draft.**
  2. Approve Test 6.
  3. Reopen the draft (Drafts at the top). 305 is **31.66666**.
- [ ] **b. Order Assistant:** session date T+2, SHO24D → 305 31.66666. Session T+1 → the current price.
- [ ] **c. Archived order as a template:**
  1. In Order Entry, search for an **archived** (processed) order of SHO24D and open it as a template.
  2. Its lines get **today's / scheduled prices**, not the old order's. Compare each with what Order Entry gives a fresh line.
  3. With 305 on it, delivery T+2 → 31.66666.
- [ ] **d. Editing an existing order:**
  - It opens with **its own** delivery, invoice and order dates, not your session date.
  - It **keeps its saved prices**. If any differ from the right price for its delivery date, the amber bar lists them, with **Update Prices**.
  - Change the delivery date: the bar is checked again for the new date (prices still only change when you click Update Prices).
  - Ignore the bar and save: the order keeps its prices.
- [ ] **e. Changing customer:** new order for SHO24D with 120 and 305, then change the customer to **BOX020**. The lines re-price to **Boxer** prices.
- [ ] **f. Switching warehouse** (top-bar dropdown 01.HOF_MAK → 01.HOF_POL) with lines on the order:
  - The lines move to 01.HOF_POL and re-price there.
  - SHO24D is a Makhado customer, so the wrong-warehouse warning blocks saving. That's expected.
  - Switch back.
- [ ] **g. A price changed while an order is open:**
  1. Order Entry for SHO24D with 003, delivery **T**. Don't save yet.
  2. In another browser tab, create and approve a batch: Shoprite 003 unit **19.50**, effective **today**.
  3. Back in the first tab, save. 003 is saved at the **old** price; an open screen isn't re-priced.
  4. **App:** Open Orders lists the order.
  5. Open it (View). It delivers **today**, so there's no Edit; click **Update Prices**.
  6. Order Entry opens it **prices-only**: the header, description, discount and lines are locked ("Delivers … only the prices can be updated"). Line 003 is **highlighted amber** with **→ 19.50000** under the price; the bar says "1 line not on the … price".
  7. **Update order** is greyed out until you click **Update Prices**. Click it, then Update order. 003 is now 19.50, and the order drops off Open Orders.

---

## 9. A Customer on a 0% Tax Type (ZBF01D)

ZBF01D is on the **Delivered** list. 305 there is now 61.90.

1. **App:** batch **"Test 7"**: Delivered, 305 unit **62.10**, effective **today**. Approve.
   - [ ] **Evolution,** Delivered 305: incl 62.10, excl **54.00**.
2. **App:** Order Assistant for ZBF01D (Order Entry only takes corporate customers) with 305 × 6.
   - [ ] Rate **0%**, Price (Incl) **54.00**, line **R324.00**, Tax R0.00. Not 62.10 / 15%.
   - ZBF01D's own tax type (6, Zero Rate Output) beats the item's 15%, as in Evolution.
3. **Evolution:** key an order for ZBF01D with 305 × 6.
   - [ ] Same, **R324.00**.
4. **App:** Open Orders.
   - [ ] ZBF01D's orders are **not** listed.

---

## 10. Warehouse Prices

**Evolution (dev): make two differences.** In SSMS:
```sql
-- 020 Guava Nectar 2 L, Shoprite: 01.HOF_POL becomes 28.39 (01.HOF_MAK stays 26.39)
UPDATE P SET fInclPrice = 28.39, fExclPrice = 24.68695
FROM [BA_00_LPD_CON].dbo._etblPriceListPrices P JOIN [BA_00_LPD_CON].dbo.StkItem S ON S.StockLink = P.iStockID
WHERE S.Code = '020' AND P.iPriceListNameID = 10 AND P.iWarehouseID = 48;
-- 124 Drink Yog Banana 500 ML, Shoprite: 01.HOF_MAK becomes 0 (01.HOF_POL stays 13.49)
UPDATE P SET fInclPrice = 0, fExclPrice = 0
FROM [BA_00_LPD_CON].dbo._etblPriceListPrices P JOIN [BA_00_LPD_CON].dbo.StkItem S ON S.StockLink = P.iStockID
WHERE S.Code = '124' AND P.iPriceListNameID = 10 AND P.iWarehouseID = 49;
```

**App:** Price Alerts → **Warehouse Prices**, then Refresh.
- [ ] Headers **01.HOF_MAK (Incl)**, **01.HOF_POL (Incl)** and **01.HOF_POL − 01.HOF_MAK**.
- [ ] Shoprite 020: 26.39 / 28.39 / +2.00. Shoprite 124: **0** in red / 13.49.
- [ ] **Search** "020": only 020 rows stay. Search "shoprite banana": only 124 stays. Search "02": codes starting with 02 only.
- [ ] Price-list dropdown → Shoprite: only Shoprite rows. "x of y" updates.
- [ ] Refresh is to the right of "Fix in a price batch".

**Fix 020:** tick → Fix in a price batch → in the box, choose **Use the higher price** → Fix in a price batch.
- [ ] The batch opens, effective today, with 020 at **28.39**.
- [ ] **Back** → you're on Warehouse Prices again, and 020 shows "fix in batch #n".
- [ ] Open it → Approve & Schedule → back → Refresh: 020 is gone.
- [ ] **Evolution:** 020 Shoprite = 28.39 in both warehouses.

**Fix 124:** tick → Fix in a price batch → in the box, choose **Use the 01.HOF_MAK price** (the 0 one) → Fix in a price batch.
- [ ] No error. The batch uses **13.49**: a 0 is a missing price, never a choice.
- [ ] Approve. **Evolution:** 124 Shoprite 01.HOF_MAK = 13.49.

---

## 11. PO vs Our Prices (Boxer PO)

1. Take a **Boxer** PO PDF for **BOX020** (or any Boxer store). Pick one product on it, **P**, priced from the **price list** (no deal), and note its PO unit price.
2. **App:** batch on **Boxer**: P = **PO price + 1.00**, effective today. Approve (applied).
3. Import the PO.
   - [ ] P is flagged: ours is above the PO. **Submit for Review**.
4. Price Review → open it → charge the **PO price** for P → Create.
   - [ ] **Evolution:** the order has P at the PO price.
5. Price Alerts → **PO vs Our Prices**.
   - [ ] The tab shows a count (1).
   - [ ] Open the PO: P is "to fix", with a tick box.
6. Tick P → **Fix Our Price** → Create the draft.
   - [ ] A draft batch on **Boxer** opens: P at the **PO price**, effective today.
   - [ ] Go back without approving: P shows **"in batch #n"**.
   - [ ] Approve the batch. Reopen Price Alerts: count 0. **Show Settled POs** → P is **Fixed**.
   - [ ] **Evolution:** P on Boxer = the PO price.
7. Repeat 1–5 with another product, and **Dismiss** it with a reason.
   - [ ] It shows as Dismissed with your reason.
8. Repeat with a third product: **Fix Our Price** first (a draft batch is created), then **Dismiss** the same line.
   - [ ] The Dismiss box says a fix is on its way (price batch #…).
   - [ ] After dismissing, the pop-up says the draft batch was deleted (or the item taken out of it), and Price Batches no longer shows it.
   - [ ] With **Show Settled POs** ticked, a settled PO has no tick box in the table heading.

(A PO product priced from a **deal** is in the deals file, scenario 14.)

---

## 12. Broken Price-List Rows

**Evolution (dev): break 122** (Drink Yog Apricot 500 ML, Shoprite, 01.HOF_MAK). The incl goes to 14.49 and the excl stays 11.73:
```sql
UPDATE P SET fInclPrice = 14.49
FROM [BA_00_LPD_CON].dbo._etblPriceListPrices P JOIN [BA_00_LPD_CON].dbo.StkItem S ON S.StockLink = P.iStockID
WHERE S.Code = '122' AND P.iPriceListNameID = 10 AND P.iWarehouseID = 49;
```

**App:** Price Alerts → **Broken Price-List Rows**, then Refresh.
- [ ] 122 listed: Shoprite, 01.HOF_MAK, excl 11.73, stored incl 14.49, correct incl **13.4895**, "Evolution overcharges".
- [ ] **Order Entry** for SHO24D with 122: the app charges **13.4895** (excl + VAT) and marks the line "check price list".
- [ ] **Evolution:** an inclusive order for SHO24D with 122 charges **14.49**.

**Fix, option 1:** tick 122 → Fix in Evolution → in the box, choose **Keep the excl, correct the incl** → Fix in Evolution.
- [ ] "1 price fixed". The row leaves the list.
- [ ] **Evolution:** 122 Shoprite 01.HOF_MAK: incl **13.4895**, excl 11.73.

Note: Evolution keeps this excl to the cent, so excl + VAT is 13.4895, not 13.49. Use option 2 when the incl was right.

**Fix, option 2:** run the break SQL again → Refresh → tick 122 → Fix in Evolution → in the box, choose **Keep the incl, correct the excl** → Fix in Evolution.
- [ ] **Evolution:** incl **14.49**, excl **12.60** (14.49 ÷ 1.15, rounded down).

---

## 13. Approval and Access Rights

**Setup:** Users & Roles → Access. Give a non-admin user (e.g. Douglas) **"Price batches: draft"** only.

**As Douglas:** a batch on Shoprite, 012 21.00, effective T+3 → Send for Approval.
- [ ] No Approve & Schedule button.
- [ ] Can't change it while it waits. Can **Take Back to Draft**.
- [ ] Price Alerts: no tick boxes or "Fix in Evolution" on Broken Price-List Rows. Fix Our Price works (it only makes a draft).

**As admin:** the Pricing badge shows 1.
- [ ] Change 012 to 21.25 → Save Changes.
- [ ] **Send Back** with a reason.

**As Douglas:**
- [ ] The reason shows in red, and the badge shows 1.
- [ ] The line shows **"approver changed · was 21.00"**.
- [ ] Send it again.

**As admin:** **Cancel** it.

**Rights:** take all pricing rights off Douglas.
- [ ] The Pricing tab only shows Price Review (if he has it).

---

## 14. Guard Rails

- [ ] **Past date:** a new batch effective **yesterday** is refused.
- [ ] **Late approval:** a draft whose effective date has passed can't be sent or approved until its date changes.
- [ ] **Product not on a list:** a batch with Shoprite + a list where 120 has no price shows "not on this list" for that list. It can't be priced there.
- [ ] **9 price lists** in one batch is refused.
- [ ] **Cancel a scheduled batch** (e.g. Test 3 in scenario 6): the app goes back to the earlier price.
- [ ] **Delete a draft:** it's gone.

---

## 15. Large Quantities and Rounding

**What this shows:** a pack price becomes a unit price **rounded down to 5 decimals**. For example, R185.00 for 6 becomes 30.83333, not 30.833333…. Each unit loses a tiny fraction of a cent. On a normal order it doesn't show, but on **very large** quantities it adds up to a few cents. It's always **under**, never over, on orders saved **inclusive** (all app orders). On **exclusive** orders keyed in Evolution, VAT is rounded per line, so a cent can go either way, even on small orders. None of this changes the unit prices, so Price Alerts and Order Import don't flag it.

**Where it starts** (the order total against packs × pack price):

| Product (price list) | Pack price → unit | Inclusive order: first 1c | 5c | Exclusive order: first 1c |
|---|---|---|---|---|
| 305 (Shoprite) | 185.00 / 6 → 30.83333 | **251 packs** (1,506 units) | 2,251 packs | **10 packs** (1c **over**) |
| 003 (Shoprite, 0%) | 135.00 / 7 → 19.28571 | **167 packs** (1,169 units) | 1,501 packs | same as inclusive (no VAT) |
| 305 (Boxer) | 200.00 / 6 → 33.33333 | 250 packs | 2,250 packs | **5 packs** (1c **over**) |
| 012 (Boxer, 0%) | 205.00 / 10 → 20.50 | never: it divides exactly | never | never |

A difference of **R1.00** needs about 20,000 packs on an exclusive order, and isn't reached on an inclusive order even at 20,000 packs.

**Setup:** batch **"Test 8"**, effective **today**, on Shoprite and Boxer:
- Shoprite: 305 **P 185.00**, 003 **P 135.00**
- Boxer: 305 **P 200.00**, 012 **P 205.00**

Approve it; it's applied at once. This puts the Test 1 prices back, whatever later scenarios changed.

**App, Order Entry for SHO24D** (Shoprite). Type the quantities and read each line's total; you don't need to save:

| Line | Qty | Expect line total | Packs × pack price |
|---|---|---|---|
| 305 | 60 (10 packs) | **1,850.00** | 1,850.00 |
| 305 | 1,500 (250 packs) | **46,250.00** | 46,250.00 |
| 305 | 1,506 (251 packs) | **46,434.99** | 46,435.00, 1c under |
| 305 | 6,000 (1,000 packs) | **184,999.98** | 185,000.00, 2c under |
| 003 | 70 (10 packs) | **1,350.00** | 1,350.00 |
| 003 | 1,169 (167 packs) | **22,544.99** | 22,545.00, 1c under |
| 003 | 7,000 (1,000 packs) | **134,999.97** | 135,000.00, 3c under |

- [ ] The line totals match.
- [ ] **Order Entry for BOX020** (Boxer): 305 × 6,000 → **199,999.98**. 012 × 10,000 → **205,000.00** (exact).

**Evolution, inclusive orders:** key the same lines for SHO24D (305 × 6,000 and 003 × 7,000).
- [ ] The same totals as the app: **184,999.98** and **134,999.97**.
- If Evolution shows 185,000.00, it calculates line totals differently from the app. **Tell me.**

**Evolution, exclusive orders.** Confirmed 2026-12-03: Evolution takes the unit excl as incl ÷ 1.15 to 5 decimals, then rounds the line excl and its VAT to the cent (half up), per line:

| Customer | Line | Expect excl + VAT = total | Packs × pack price |
|---|---|---|---|
| SHO24D | 305 × **60** | 1,608.70 + 241.31 = **1,850.01** | 1,850.00, **1c over** |
| SHO24D | 305 × 600 | 16,086.95 + 2,413.04 = **18,499.99** | 18,500.00, 1c under |
| SHO24D | 305 × 6,000 | 160,869.54 + 24,130.43 = **184,999.97** | 185,000.00, 3c under |
| SHO24D | 003 × 7,000 | 134,999.97 + 0.00 = **134,999.97** | 135,000.00, 3c under |
| BOX005 | 305 × **30** | 869.57 + 130.44 = **1,000.01** | 1,000.00, **1c over** |
| BOX005 | 305 × 6,000 | 173,913.00 + 26,086.95 = **199,999.95** | 200,000.00, 5c under |

- [ ] Note what Evolution shows for each line, and **send me any that differ**. A difference tells us how Evolution rounds VAT, per line or per document.

**App, Price Alerts:** Refresh Open Orders.
- [ ] **None** of these orders are listed. Their unit prices are right; only the totals have rounded.

**Order Import:**
- Imports compare the PO's **unit** price with ours, to within half a cent; only the order total uses the R1.00 check. A big quantity can't make a line "to fix".
- [ ] If you have a Boxer PO with a large quantity of 305 (it rarely will), import it. It isn't flagged.

**Deals typed excl:** this needs the deals file, scenario 3 (BOX005, 020 at **21.73913 excl** = **24.99999** incl).
- [ ] **App,** Order Entry for BOX005, 020 × **1,000**, delivery T+5 → **24,999.99**. That's 1c under 25.00 × 1,000.
- [ ] **Evolution:** the same order. Tell me if it shows 25,000.00.

**What this means:** with your usual quantities (well under 250 packs a line), inclusive orders, which are all app orders, never show a difference. Only exclusive orders keyed in Evolution can be a cent out, because of VAT rounding, and that's Evolution's rounding, not the prices.

---

### When You're Done

1. Run `reset_pricing_test_data.sql` with `@Go = 1`. It puts back every price the app wrote, including the Broken Price-List Rows fixes, and deletes the batches.
2. Put back what you changed by hand (scenarios 10 and 12):
```sql
UPDATE P SET fInclPrice = 26.39, fExclPrice = 22.94 FROM [BA_00_LPD_CON].dbo._etblPriceListPrices P JOIN [BA_00_LPD_CON].dbo.StkItem S ON S.StockLink = P.iStockID WHERE S.Code = '020' AND P.iPriceListNameID = 10 AND P.iWarehouseID IN (48, 49);
UPDATE P SET fInclPrice = 13.49, fExclPrice = 11.73 FROM [BA_00_LPD_CON].dbo._etblPriceListPrices P JOIN [BA_00_LPD_CON].dbo.StkItem S ON S.StockLink = P.iStockID WHERE S.Code IN ('122', '124') AND P.iPriceListNameID = 10 AND P.iWarehouseID IN (48, 49);
```
3. Orders and credit notes you made in Evolution stay. Cancel them there if you want.

## 16. Two Batches for the Same Item

**What this shows:** when another open batch (draft, waiting for approval or scheduled) already prices an item on a price list, the batch grid shows a **dot** beside the New box. On the **same effective date**, Send for approval and Approve warn you first, because only one price can apply: **the batch approved last wins**.

**Setup:** batch **"Test 9"** on Shoprite, 120 unit **13.25**, effective **T+3**. Approve it (scheduled).

1. **New batch "Test 10"** on Shoprite, effective **T+3** (the same date).
   - [ ] 120's New box has an **amber dot**. Click it: "Batch #… (scheduled): 13.25 from …" and "Same date as this batch: the one approved last wins". × closes it.
   - [ ] Switch 120's As to **P**: the pop-up shows the pack price, **132.50**.
2. Type 120 unit **13.49** and click **Send for approval**.
   - [ ] The confirmation has an amber box: "1 price is already set from … in another batch: Shoprite 120: batch #… (scheduled, NJ) sets 13.25, this batch 13.49". Click Cancel.
3. Change Test 10's effective date to **T+4** and save.
   - [ ] The dot turns **grey** (another date). Send for approval: **no** amber box. Both stand: 13.25 from T+3, 13.49 from T+4.
4. Set Test 10 back to **T+3** and **Approve** it (as an approver).
   - [ ] The amber box says approving replaces those prices.
   - [ ] After approving, Order Entry for SHO24D with delivery T+3: 120 is **13.49** (approved last).
5. Open **Test 9** again.
   - [ ] 120 shows the amber dot pointing at Test 10.
6. **Clean up:** cancel Test 9 and Test 10.
   - [ ] Neither shows a dot any more (cancelled batches don't count).

---

## 17. Prices Typed Excl VAT

1. New batch on **SHOPRITE** for tomorrow. Switch the header to **Excl VAT**.
   - [ ] The Current column says **excl** and shows Evolution's excl prices.
2. Type **10** (unit) on item 120.
   - [ ] The label beside it says **excl**; hovering it shows **Incl VAT: 11,50** (15% VAT).
   - [ ] Δ% compares with the current excl price.
3. Switch the header back to **Incl VAT**.
   - [ ] The 10 stays, now labelled **incl**. Undo puts it back to excl.
4. Switch to Excl again, save, close and reopen.
   - [ ] The batch opens on Excl VAT with the line labelled excl.
5. Approve it, then **Apply Now** (or wait for the day).
   - [ ] Evolution: excl **10,00000** exactly, incl **11,50000**.
6. A price whose incl isn't exact, e.g. pack 170 excl on a pack of 6:
   - [ ] Evolution: excl **28,33333**, incl **32,58332** (rounded down, never up).

---

## 18. Go-Live Check: Incl and Excl Land Exactly

The maths is covered by `backend/tests/test_incl_excl_loads.py` (screen, backend and SQL give the same numbers). This checks the real database.

1. One batch on **Shoprite** for today, lines typed as below. Switch each line's Incl / Excl as shown:

   | Item | Typed | VAT | Evolution after Apply Now (incl / excl) |
   |---|---|---|---|
   | 120 | unit **19.99 excl** | 15% | **22.98850** / **19.99000** |
   | 305 | pack **49.50 incl** (pack 6 → 8.25) | 15% | **8.25000** / **7.17391** |
   | 003 | pack **49.50 excl** (pack 7) | 0% | **7.07142** / **7.07142** |
   | 012 | unit **19.99 incl** | 0% | **19.99000** / **19.99000** |

2. Approve, **Apply Now**, then run the SQL at the top of this file.
   - [ ] Every row is as in the table, in 01.HOF_MAK and 01.HOF_POL. The typed side is exact; the other side is never rounded up.
3. Order in the app for **SHO24D**, 12 of each, delivery today.
   - [ ] The line prices are the incl column above; 120's line is 12 × 22.9885 = **R275.86**.
4. Run `backend/sql/diagnostics/check_pricing_golive.sql` (read-only).
   - [ ] Section 6: **PASS** on all four "Price lists" lines. D5 is empty.
5. In Evolution, change 120's Shoprite price in 01.HOF_POL by hand, then run the check again.
   - [ ] **WARN**; D5 lists it as **DIFFERENT NOW**. Put it back (or re-run the batch).

---

## 19. Screens: Keys, Search, Warehouses, By Item, Print

1. **Batch editor keys.** New batch on **Shoprite + Boxer**. Type a price in the Boxer column of a line, then press **Arrow Down** three times and **Arrow Up** once.
   - [ ] The cursor stays in the **Boxer** column, one line at a time. No price changes, and the typed one is still there.
   - [ ] On a line where the item isn't on Boxer (no box), the arrow skips to the next line that has one. **Tab** still goes across the lists.
2. **Batch editor search.** Type **yog** in the search box.
   - [ ] Only yoghurt lines show and it says e.g. **"66 of 211 lines"**. Typing a category name (**Juice**) works too.
   - [ ] Type a price on a line, search for something else so that line is hidden, then **Save**, close and reopen: the hidden line's price is saved.
3. **Customer Prices: warehouses.** Price Enquiry → By Customer, **SHO24D**.
   - [ ] There's no warehouse dropdown next to the customer. An item with the same price in both warehouses shows **one** price-list line, Whse **MAK + POL**.
   - [ ] Item **020** (different price in 01.HOF_POL, scenario 10) shows **two** lines, amber, marked **≠ differs**.
   - [ ] The warehouse tick-box next to the search still hides a warehouse, without loading again.
4. **Price list: warehouses.** Price Batches → Price Lists → **Shoprite**.
   - [ ] Same as above: one line per item, two amber lines for 020.
5. **By Item.** Price Enquiry → **By Item**, pick **120**.
   - [ ] Every price list with its price, customers and **MAK + POL**; lists with customers but no price under **Not priced**.
   - [ ] Running deals for 120 with the number of customers each covers; the contract opens on a click.
   - [ ] Pick the category **Yoghurt** instead: every yoghurt item, one block each.
6. **Print a price list.** Shoprite price list → **Print**, with **Excl** ticked and the category **Milk** picked.
   - [ ] A PDF opens: company, "Price list: Shoprite", "Prices excl VAT", printed on / by on **every** page, only Milk items, unit and pack price excl.

---

## 20. Warehouse Differences: Intended, And The Warehouse Setting

Needs `backend/sql/rollout/pricing_round2_phase3.sql` run on the database (it seeds 01.HOF_MAK main + 01.HOF_POL).

1. Price Alerts → **Warehouse Prices**: tick item **020** on Shoprite (different in 01.HOF_POL, scenario 10) → **Difference Is Intended…**, reason "POL delivery cost".
   - [ ] 020 leaves the list. **Intended (1)** shows it as **Hidden**, with the reason, who and when. The card's count drops by one.
   - [ ] Agents / drafters without *Price batches: approve* don't see the button.
2. Change 020's 01.HOF_POL price (a batch, or by hand in Evolution) and **Refresh**.
   - [ ] 020 is back in the list; Intended shows it as **Price changed**.
3. **Undo** it in Intended.
   - [ ] Gone from Intended; the alert stays in the list. The record is kept (`_tb_SOPriceWhseException`, bActive 0).
4. **The setting doesn't change anything today:** with the table as seeded, every pricing screen looks as before (batch grid "current" = 01.HOF_MAK with 01.HOF_POL alongside; Price Enquiry warehouses; the fix batch reason "01.HOF_MAK and 01.HOF_POL made the same").
5. *(Optional, dev only)* add a third warehouse: `INSERT INTO [SOAssistant].dbo._tb_SOPricingWarehouse (iWhseID, cRole, iSort) VALUES (92, 'PRICING', 3);`, restart the backend.
   - [ ] Price Enquiry's warehouse tick-box lists 01.HOF_ROS; Warehouse Prices compares it with 01.HOF_MAK too. Delete the row afterwards.

---
