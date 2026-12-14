/******************************************************************************
 Sales Order app — lookup / history views + app tables
 ------------------------------------------------------------------------------
 All objects live in the dedicated app database [SOAssistant]. The views
 reference the live Evolution company database via three-part names
 ([BA_00_LPD_CON].dbo.<table>). The app tables keep audit / contact-log data
 isolated from the ERP schema so Evolution upgrades won't touch them.

 Prereq: CREATE DATABASE SOAssistant;  (done manually)

 The USE + GO batches are required because CREATE/ALTER VIEW must be the
 first statement in its batch.

 Object list (21 views + 2 functions + 1 procedure + tables):
   Views     — _vw_SOActiveDeals, _vw_SOAgentDefaultWhse, _vw_SOCustomerDetail,
               _vw_SOCustomerInvoiceHistory, _vw_SOCustomerOrdersPerDay,
               _vw_SOCustomers, _vw_SOInventory,
               _vw_SOPriceListPrices, _vw_SOProjects, _vw_SORoute,
               _vw_SORouteOptions, _vw_SOTelesaleOptions, _vw_SOSalesRep,
               _vw_SOCategoryOptions, _vw_SOCorporateGroups,
               _vw_SOSalesOrderConfig, _vw_SOSeasonalFactors,
               _vw_SOSettlementTerms, _vw_SOTaxTypes, _vw_SOWarehouses,
               _vw_SODraftOrderLines
   Functions — _fn_SOCustomerPriceAsOf(@asOf date) — resolves deal/list price
               for a given session date; replaces the old _vw_SOCustomerPrice.
               _fn_SOOrderIntake(@from date, @to date, @cats) — one row per order
               created in the range (Order Intake dashboard).
   Tables    — _tb_SOOrderAssistantAudit, _tb_SOCustomerContactLog,
               _tb_SOCustomerAssignmentAudit, _tb_SOTargets, _tb_SOAppUsers,
               _tb_SOCustomerItemMap, _tb_SOImportPriceDecision,
               _tb_SOImportDocument, _tb_SOImportReview, _tb_SODraftOrder,
               Pricing (section 5a): _tb_SOPriceBatch, _tb_SOPriceBatchList,
               _tb_SOPriceChange, _tb_SOPriceApplyLog, _tb_SOPriceScheduledUse,
               _tb_SOPriceInvoiceAlert (Price Alerts: invoiced wrong prices dealt with),
               _tb_SOPriceBatchEvent, _tb_SOPriceBatchSubmitted (batch approval);
               Volume discount contracts (section 5b): _tb_SODealBatch,
               _tb_SODealBatchTarget, _tb_SODealChange, _tb_SODealBatchEvent,
               _tb_SODealBatchSubmitted, _tb_SODealWriteLog;
               Access rights: _tb_SORoleRight, _tb_SOAppUserRight
   Procedure — _sp_SOApplyScheduledPrices (section 5a) — writes due
               scheduled price changes to Evolution's price lists.
******************************************************************************/

USE [SOAssistant];
GO

-- =============================================================================
-- 1. _vw_SOActiveDeals  (customer- and group-level volume discount deals
--     that are effective today)
-- =============================================================================
-- Exposes CL.DCLink + iStockID so _fn_SOCustomerPriceAsOf can APPLY on IDs
-- (cheaper for the optimizer than Account + StockCode text keys).
-- fPriceDiscExcl / fPriceDiscIncl are both derived in the inner subselect
-- from cEnterInclExcl: if the deal is captured Excl ('E'), fPriceDisc is the
-- Excl price and Incl is grossed up by TaxRate; otherwise fPriceDisc is the
-- Incl price and Excl is derived by stripping the TaxRate.
--
-- Rounding: derived prices are truncated to 5 DECIMALS (the Evolution
-- inventory price default, 2026-11-15; was FLOOR to the cent), never rounded
-- up. Overcharging a corporate customer triggers a price-claim; undercharging
-- doesn't. The + 0.0001 absorbs float noise (1.15 x 10 = 11.4999999...) so
-- an exact price isn't floored a step down.
--
-- 2026-11-17 (Volume Discount Contracts): contracts ON HOLD are left out;
-- iVDLnID / iVDID exposed (the resolver's tie-break: latest effective, then
-- newest line); the customer group is a LEFT JOIN (a customer without a
-- group still gets its own deals). "All Customers" contracts (bARAPAll) are
-- NOT included: none exist, and the extra branch cost ~25 ms on every price
-- lookup (measured 2026-11-17); the app doesn't create them.
--
-- No date filter here — this view intentionally returns every deal row
-- (past, current, future). _fn_SOCustomerPriceAsOf applies the
-- effective/expiry window against its @asOf parameter so the price resolver
-- can honour the rep's session date, not the server clock.
CREATE OR ALTER VIEW dbo._vw_SOActiveDeals AS
SELECT 'Customer Deal' AS DealType,
       CL.Account, CL.DCLink, CL.Name,
       GRP.Code AS CustGroup,
       VD.iStockID, VD.IDVDLn AS iVDLnID, VD.IDVD AS iVDID,
       VD.StockCode, VD.Description_1,
       VD.dEffDate, VD.dExpDate,
       VD.fQuantity, VD.fPriceDiscExcl, VD.fPriceDiscIncl
FROM   [BA_00_LPD_CON].dbo.Client CL
LEFT JOIN [BA_00_LPD_CON].dbo.Cliclass GRP ON GRP.IdCliClass = CL.iClassID
JOIN   ( SELECT VD.IDVD, VD.iARAPID, VD.iGroupID,
                VDLN.IDVDLn, VDLN.iStockID,
                STK.Code AS StockCode, STK.Description_1,
                VDLN.dEffDate, VDLN.dExpDate,
                VDLVL.fQuantity, VDLVL.fPriceDisc
                ,CASE WHEN VDLN.cEnterInclExcl = 'E' THEN  VDLVL.fPriceDisc
                 ELSE FLOOR(100.0/(100+TaxRate)*VDLVL.fPriceDisc*100000 + 0.0001)/100000.0 END fPriceDiscExcl
                ,CASE WHEN VDLN.cEnterInclExcl = 'E' THEN  FLOOR((100+TaxRate)/100.0*VDLVL.fPriceDisc*100000 + 0.0001)/100000.0
                 ELSE VDLVL.fPriceDisc  END fPriceDiscIncl
         FROM   [BA_00_LPD_CON].dbo._etblVDAR VD
         JOIN   [BA_00_LPD_CON].dbo._etblVDLnAR    VDLN  ON VDLN.iVDID = VD.IDVD
         JOIN   [BA_00_LPD_CON].dbo._etblVDLnLvlAR VDLVL ON VDLVL.iVDLnID = VDLN.IDVDLn
         JOIN   [BA_00_LPD_CON].dbo.StkItem STK  ON STK.StockLink = VDLN.iStockID
         JOIN   [BA_00_LPD_CON].dbo._etblStockDetails DET ON DET.StockID = STK.StockLink AND DET.WhseID < 1
         JOIN   [BA_00_LPD_CON].dbo.TaxRate TAX  ON TAX.idTaxRate = DET.TTInvID
         -- A contract ON HOLD gives no deals (Evolution's "Contract On Hold").
         WHERE  VD.bOnHold = 0 AND VD.iARAPID > 0
       ) VD ON VD.iARAPID = CL.DCLink

UNION ALL

SELECT 'Group Deal' AS DealType,
       CL.Account, CL.DCLink, CL.Name,
       GRP.Code AS CustGroup,
       VD.iStockID, VD.IDVDLn AS iVDLnID, VD.IDVD AS iVDID,
       VD.StockCode, VD.Description_1,
       VD.dEffDate, VD.dExpDate,
       VD.fQuantity, VD.fPriceDiscExcl, VD.fPriceDiscIncl
FROM   [BA_00_LPD_CON].dbo.Client CL
LEFT JOIN [BA_00_LPD_CON].dbo.Cliclass GRP ON GRP.IdCliClass = CL.iClassID
JOIN   ( SELECT VD.IDVD, VD.iARAPID, VD.iGroupID,
                VDLN.IDVDLn, VDLN.iStockID,
                STK.Code AS StockCode, STK.Description_1,
                VDLN.dEffDate, VDLN.dExpDate,
                VDLVL.fQuantity, VDLVL.fPriceDisc
                ,CASE WHEN VDLN.cEnterInclExcl = 'E' THEN  VDLVL.fPriceDisc
                 ELSE FLOOR(100.0/(100+TaxRate)*VDLVL.fPriceDisc*100000 + 0.0001)/100000.0 END fPriceDiscExcl
                ,CASE WHEN VDLN.cEnterInclExcl = 'E' THEN  FLOOR((100+TaxRate)/100.0*VDLVL.fPriceDisc*100000 + 0.0001)/100000.0
                 ELSE VDLVL.fPriceDisc  END fPriceDiscIncl
         FROM   [BA_00_LPD_CON].dbo._etblVDAR VD
         JOIN   [BA_00_LPD_CON].dbo._etblVDLnAR    VDLN  ON VDLN.iVDID = VD.IDVD
         JOIN   [BA_00_LPD_CON].dbo._etblVDLnLvlAR VDLVL ON VDLVL.iVDLnID = VDLN.IDVDLn
         JOIN   [BA_00_LPD_CON].dbo.StkItem STK  ON STK.StockLink = VDLN.iStockID
         JOIN   [BA_00_LPD_CON].dbo._etblStockDetails DET ON DET.StockID = STK.StockLink AND DET.WhseID < 1
         JOIN   [BA_00_LPD_CON].dbo.TaxRate TAX  ON TAX.idTaxRate = DET.TTInvID
         -- A contract ON HOLD gives no deals (Evolution's "Contract On Hold").
         WHERE  VD.bOnHold = 0 AND ISNULL(VD.iARAPID, 0) = 0 AND VD.iGroupID > 0
       ) VD ON VD.iGroupID = CL.iClassID;
GO

-- =============================================================================
-- 2. _vw_SOAgentDefaultWhse  (telesales agent -> default DC warehouse)
--     Filters to the two valid DCs (48 = 01.HOF_POL, 49 = 01.HOF_MAK) and
--     only active agents. NO LONGER USED by the app (2026-11-17): the user's
--     warehouse is kept in _tb_SOAppUsers.iDefWhseID and Evolution's agent
--     record is never written. Kept for ad-hoc queries.
-- =============================================================================
CREATE OR ALTER VIEW dbo._vw_SOAgentDefaultWhse AS
SELECT
    AG.idAgents,
    AG.cAgentName,
    AG.cDescription,
    AG.iDefWhseId,
    WH.Code         AS WhseCode,
    AG.bAgentActive
FROM [BA_00_LPD_CON].dbo._rtblAgents AG
JOIN [BA_00_LPD_CON].dbo.WhseMst WH ON WH.WhseLink = AG.iDefWhseId
WHERE AG.bAgentActive = 1
  AND WH.WhseLink IN (48, 49);
GO

-- =============================================================================
-- 3. _vw_SOCustomerDetail  (credit / terms / addresses / contact / tax)
--     Full field set — the Sales Order Entry screen uses address+contact panels.
-- =============================================================================
CREATE OR ALTER VIEW dbo._vw_SOCustomerDetail AS
SELECT
    C.DCLink,
    C.Account, C.Name,
    C.ulARRoute AS Route,
    -- The customer's DC on their card; the order screens warn when it is
    -- not the DC the order is captured from (services/dc_warehouse.py).
    C.ulARDistCentre AS DistCentre,
    C.Physical1, C.Physical2, C.Physical3, C.Physical4, C.Physical5, C.PhysicalPC,
    C.Post1,     C.Post2,     C.Post3,     C.Post4,     C.Post5,     C.PostPC,
    C.Contact_Person, C.Telephone, C.Telephone2, C.EMail,
    C.iDefTaxTypeID,
    C.Credit_Limit,
    ISNULL(C.CheckTerms, 0)         AS CheckTerms,
    ISNULL(t.cCode, '')             AS TermsCode,
    ISNULL(t.iAgeTypeOption, 0)     AS AgeTypeOption,   -- 0 = Invoice date, 1 = Statement (month-end)
    td.TermsDays,
    cutoff.CutoffDate,
    ISNULL((
        SELECT ROUND(SUM(Outstanding), 2)
        FROM [BA_00_LPD_CON].dbo.PostAR
        WHERE AccountLink = C.DCLink
    ), 0) AS TotalOutstanding,
    ISNULL((
        -- Statement terms: an invoice is overdue when its month-end-of-TxDate
        --   is before (today − TermsDays). All invoices in a calendar month
        --   share the same due date.
        -- Invoice-date terms: an invoice is overdue when its TxDate is before
        --   (today − TermsDays). Day-N is still within terms; day-(N+1) tips.
        SELECT ROUND(SUM(p.Outstanding), 2)
        FROM [BA_00_LPD_CON].dbo.PostAR p
        WHERE p.AccountLink = C.DCLink
          AND ISNULL(p.Outstanding, 0) > 0
          AND (
                (ISNULL(t.iAgeTypeOption, 0) = 1 AND EOMONTH(p.TxDate)      < cutoff.CutoffDate)
             OR (ISNULL(t.iAgeTypeOption, 0) = 0 AND CAST(p.TxDate AS date) < cutoff.CutoffDate)
          )
    ), 0) AS OverdueAmount,
    ISNULL((
        SELECT SUM(OrdTotIncl)
        FROM [BA_00_LPD_CON].dbo.InvNum
        WHERE DocType  = 4
          AND DocState IN (1)
          AND AccountID = C.DCLink
    ), 0) AS TotalOrdered
FROM [BA_00_LPD_CON].dbo.Client C
LEFT JOIN [BA_00_LPD_CON].dbo._etblTerms t ON t.iTermID = C.iAgeingTermID
CROSS APPLY (
    SELECT CASE ISNULL(C.AccountTerms, 0)
        WHEN 0 THEN ISNULL(t.iIntervalOption, 0)
        WHEN 1 THEN ISNULL(t.iInterval1Days, 0)
        WHEN 2 THEN ISNULL(t.iInterval2Days, 0)
        WHEN 3 THEN ISNULL(t.iInterval3Days, 0)
        WHEN 4 THEN ISNULL(t.iInterval4Days, 0)
        WHEN 5 THEN ISNULL(t.iInterval5Days, 0)
        WHEN 6 THEN ISNULL(t.iInterval6Days, 0)
        ELSE 0
    END AS TermsDays
) td
CROSS APPLY (
    -- Uniform cutoff for both aging types: today − TermsDays. The OverdueAmount
    -- subquery decides whether to compare TxDate directly (invoice-date terms)
    -- or EOMONTH(TxDate) (statement/month-end terms) against this date.
    SELECT DATEADD(day, -td.TermsDays, CAST(GETDATE() AS date)) AS CutoffDate
) cutoff;
GO

-- =============================================================================
-- 4. _vw_SOCustomerInvoiceHistory  (invoiced history + open orders)
--     Unions PostST invoice-side rows (last 8 weeks) with OPEN sales orders
--     (InvNum, DocType=4, DocState=1 = Unprocessed).
--
--     Invoice-side includes:
--       • 'OInv' — Order-invoiced
--       • 'Inv'  — Direct invoice
--       • 'Crn'  — Credit note (quantities + amounts flipped to negative so
--                  returns subtract from the customer's running qty / spend)
--
--     Extra columns:
--       • Id    — the PostST posting type (passed through; set to 'SO' for
--                 open sales-order rows so a downstream consumer can tell
--                 the source apart without re-joining).
--       • Size  — StkItem.ulIISize (litres/kg per unit). The Order
--                 Assistant history grid sorts items in a category by it.
--       • Litre — ulIISize * signed Quantity, so volume aggregation (per
--                 category or per week) works directly off the view.
--
--     Credit-note sign convention:
--       PostST stores returns as Debit > 0 / Credit = 0. The CASE WHEN
--       Credit > 0 THEN +qty ELSE -qty mirrors that onto Quantity, VAT and
--       InclAmount so a credited line appears as a negative in the history
--       grid (matching how the customer actually transacted).
--
--     ExclAmount is `Credit - Debit`: positive for sales, negative for
--     credits — no CASE needed because that subtraction already carries
--     the sign.
--
--     OnOrder = 0 for all invoice-side rows, 1 for pending SO rows.
-- =============================================================================
CREATE OR ALTER VIEW dbo._vw_SOCustomerInvoiceHistory AS
SELECT
    CL.ulARRoute                     Route,
    CL.DCLink                        CustomerAccLink,
    CL.Account                       CustomerAccount,
    CL.Account+'-'+CL.Name           CustomerAccName,
    ISNULL(CL.ulARTelesalesRep, 'None') TelesalesRep,
    -- SalesRepId: ISNULL to 0 so the column is never NULL. 0 is a safe
    -- sentinel because real SalesRep ids start at 1 — if a 0-id rep
    -- ever gets created, this column becomes ambiguous.
    ISNULL(CL.RepID, 0)              SalesRepId,
    -- SalesRep.Code (short handle like "Vincent", "M M") instead of
    -- SalesRep.Name — matches how the business refers to reps + the
    -- Analytics screen's label (both use Code). Must stay consistent
    -- across both halves of the UNION or the open-orders rows would
    -- carry a different rep display than the invoice-side rows.
    -- Falls back to 'None' when the LEFT JOIN finds nothing (NULL RepID
    -- or an orphan RepID that points at a missing SalesRep row).
    ISNULL(REP.Code, 'None')         SalesRep,
    STK.ulIIMainCategory             Category,
    STK.StockLink,
    STK.Code                         StockCode,
    STK.ulIISize                     Size,
    STK.Code+'-'+STK.Description_1   StockCodeDesc,
    ST.TxDate,
    ST.Order_No,
    ST.Id,
    CASE WHEN ST.Credit > 0 THEN ST.Quantity ELSE -ST.Quantity END                                         AS Quantity,
    STK.ulIISize * (CASE WHEN ST.Credit > 0 THEN ST.Quantity ELSE -ST.Quantity END)                        AS Litre,
    ST.Credit - ST.Debit                                                                                   AS ExclAmount,
    CASE WHEN ST.Credit > 0 THEN ST.Tax_Amount             ELSE -ST.Tax_Amount             END             AS VAT,
    CASE WHEN ST.Credit > 0 THEN ST.Credit + ST.Tax_Amount ELSE -ST.Debit  - ST.Tax_Amount END             AS InclAmount,
    0                                                                                                      AS OnOrder
FROM [BA_00_LPD_CON].dbo.PostST ST
JOIN [BA_00_LPD_CON].dbo.Client CL ON CL.DCLink = ST.DrCrAccount
LEFT JOIN [BA_00_LPD_CON].dbo.SalesRep REP ON REP.idSalesRep = CL.RepID
JOIN [BA_00_LPD_CON].dbo.StkItem STK ON STK.StockLink = ST.AccountLink
WHERE ST.Id IN ('Crn', 'OInv', 'Inv')
  AND ST.TxDate >= DATEADD(WEEK, -12, GETDATE())
  AND STK.Code <> '999000'

UNION ALL

SELECT
    CL.ulARRoute                              Route,
    CL.DCLink                                 CustomerAccLink,
    CL.Account                                CustomerAccount,
    CL.Account+'-'+CL.Name                    CustomerAccName,
    ISNULL(CL.ulARTelesalesRep, 'None')       TelesalesRep,
    ISNULL(CL.RepID, 0)                       SalesRepId,
    ISNULL(REP.Code, 'None')                  SalesRep,
    STK.ulIIMainCategory                      Category,
    STK.StockLink,
    STK.Code                                  StockCode,
    STK.ulIISize                              Size,
    STK.Code+'-'+STK.Description_1            StockCodeDesc,
    NUM.OrderDate                             TxDate,
    NUM.OrderNum                              Order_No,
    'SO'                                      AS Id,
    (LIN.fQuantity - LIN.fQtyProcessed)       AS Quantity,
    STK.ulIISize * (LIN.fQuantity - LIN.fQtyProcessed) AS Litre,
    LIN.fQuantityLineTotExcl                  AS ExclAmount,
    LIN.fQuantityLineTaxAmount                AS VAT,
    LIN.fQuantityLineTotIncl                  AS InclAmount,
    1                                         AS OnOrder
FROM [BA_00_LPD_CON].dbo._btblInvoiceLines LIN
JOIN [BA_00_LPD_CON].dbo.InvNum   NUM ON NUM.AutoIndex = LIN.iInvoiceID
JOIN [BA_00_LPD_CON].dbo.Client   CL  ON CL.DCLink     = NUM.AccountID
LEFT JOIN [BA_00_LPD_CON].dbo.SalesRep REP ON REP.idSalesRep = CL.RepID
JOIN [BA_00_LPD_CON].dbo.StkItem  STK ON STK.StockLink = LIN.iStockCodeID
WHERE NUM.DocType  = 4
  AND NUM.DocState IN (1);
GO

-- =============================================================================
-- 5. _vw_SOCustomerOrdersPerDay  (per route × customer × delivery date, how
--     many open sales orders exist today — fuels the "orders placed today"
--     dot on the customer dropdown)
-- =============================================================================
CREATE OR ALTER VIEW dbo._vw_SOCustomerOrdersPerDay AS
SELECT CL.ulARRoute AS Route,
       CL.DCLink,
       CL.Account,
       NUM.DeliveryDate,
       COUNT(NUM.OrderNum) AS NoOfOrders
FROM [BA_00_LPD_CON].dbo.InvNum NUM
JOIN [BA_00_LPD_CON].dbo.Client CL ON CL.DCLink = NUM.AccountID
WHERE NUM.DocType  = 4
  AND NUM.DocState IN (1, 3, 4)   -- unprocessed, partially processed, archived
GROUP BY CL.ulARRoute, CL.DCLink, CL.Account, NUM.DeliveryDate;
GO

-- =============================================================================
-- 5a. PRICING MODULE — scheduled price-list changes (2026-11-15)
--
--   Replaces the Excel template -> zzPriceUpdates -> 01:00 job flow. Price
--   changes are captured in the app (Pricing tab) as BATCHES: one effective
--   date, one or more price lists side by side, a unit or pack price per
--   item. Nothing is deleted when applied — the batch, every change and
--   every warehouse row it updated stay here as the price history.
--
--   _tb_SOPriceBatch         one batch (effective date, status, who / when)
--   _tb_SOPriceBatchList     the price lists in a batch, in column order
--   _tb_SOPriceChange        one item x price list: what was typed (unit or
--                            pack), the unit incl it gives (5 dp, rounded
--                            down), the price it replaced, how it applied
--   _tb_SOPriceApplyLog      one row per Evolution warehouse row updated
--                            (replaces zzPriceUpdatesLog)
--   _tb_SOPriceScheduledUse  order lines charged a scheduled price before
--                            Evolution had it
--
--   Batch status: DRAFT -> SCHEDULED -> APPLIED, or CANCELLED.
--   A SCHEDULED change is charged by the app from its effective date (by
--   DELIVERY date — _fn_SOCustomerPriceAsOf below) even before Evolution
--   is updated; _sp_SOApplyScheduledPrices then writes it to Evolution.
-- =============================================================================
IF OBJECT_ID('[SOAssistant].dbo._tb_SOPriceBatch', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOPriceBatch (
        idBatch         INT IDENTITY(1,1) NOT NULL,
        cDescription    NVARCHAR(200)  NULL,
        dEffectiveDate  DATE           NOT NULL,
        cStatus         VARCHAR(12)    NOT NULL
                        CONSTRAINT DF__tb_SOPriceBatch_Status DEFAULT ('DRAFT'),
        -- How prices were produced when not typed one by one, e.g.
        -- "+6.5% on all lines (pack price, rounded down to the cent)".
        cAdjustNote     NVARCHAR(400)  NULL,
        cCreatedBy      VARCHAR(50)    NOT NULL,
        dtCreatedAt     DATETIME2(0)   NOT NULL
                        CONSTRAINT DF__tb_SOPriceBatch_Created DEFAULT (SYSDATETIME()),
        cUpdatedBy      VARCHAR(50)    NULL,
        dtUpdatedAt     DATETIME2(0)   NULL,
        cScheduledBy    VARCHAR(50)    NULL,
        dtScheduledAt   DATETIME2(0)   NULL,
        cAppliedBy      VARCHAR(50)    NULL,   -- 'SQL Agent' / 'app start-up' / a username
        dtAppliedAt     DATETIME2(0)   NULL,
        cCancelledBy    VARCHAR(50)    NULL,
        dtCancelledAt   DATETIME2(0)   NULL,
        CONSTRAINT PK__tb_SOPriceBatch PRIMARY KEY CLUSTERED (idBatch),
        CONSTRAINT CK__tb_SOPriceBatch_Status
            CHECK (cStatus IN ('DRAFT', 'SCHEDULED', 'APPLIED', 'CANCELLED'))
    );
    CREATE INDEX IX__tb_SOPriceBatch_Status
        ON [SOAssistant].dbo._tb_SOPriceBatch (cStatus, dEffectiveDate);
END;
GO

IF OBJECT_ID('[SOAssistant].dbo._tb_SOPriceBatchList', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOPriceBatchList (
        idBatch         INT          NOT NULL,
        iPriceListID    INT          NOT NULL,   -- _etblPriceListName.IDPriceListName
        cPriceListName  VARCHAR(50)  NOT NULL,   -- name when added (display / log)
        iSortOrder      INT          NOT NULL,
        CONSTRAINT PK__tb_SOPriceBatchList PRIMARY KEY CLUSTERED (idBatch, iPriceListID),
        CONSTRAINT FK__tb_SOPriceBatchList_Batch FOREIGN KEY (idBatch)
            REFERENCES [SOAssistant].dbo._tb_SOPriceBatch (idBatch) ON DELETE CASCADE
    );
END;
GO

IF OBJECT_ID('[SOAssistant].dbo._tb_SOPriceChange', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOPriceChange (
        idChange        INT IDENTITY(1,1) NOT NULL,
        idBatch         INT            NOT NULL,
        iPriceListID    INT            NOT NULL,
        iStockID        INT            NOT NULL,   -- StkItem.StockLink
        cStockCode      VARCHAR(20)    NOT NULL,   -- code when captured (display)
        -- What the user typed: 'U' = unit price incl, 'P' = pack price incl.
        cEnteredAs      CHAR(1)        NOT NULL,
        fEnteredPrice   DECIMAL(19, 5) NOT NULL,
        fPackSize       DECIMAL(19, 4) NOT NULL,   -- StkItem.ulIIPerCrate used to convert
        -- The unit price incl written to Evolution: the unit price typed, or
        -- ROUNDDOWN(pack / pack size, 5) — the Excel template's formula.
        fNewPriceIncl   DECIMAL(19, 5) NOT NULL,
        -- Excl at the item's own VAT rate, 5 dp rounded down. Used by the app
        -- while the change waits for Evolution; the apply procedure works out
        -- each warehouse row's excl itself (same formula, that row's VAT).
        fNewPriceExcl   DECIMAL(19, 5) NOT NULL,
        fTaxRate        DECIMAL(9, 4)  NOT NULL,
        -- The 01.HOF_MAK price when the change was saved (the screen's
        -- "current"). The apply log records every warehouse's own.
        fOldPriceIncl   DECIMAL(19, 5) NULL,
        fOldPriceExcl   DECIMAL(19, 5) NULL,
        -- Set when the price came from a % change (on the line or the batch).
        fAdjustPct      DECIMAL(9, 4)  NULL,
        -- Apply outcome: APPLIED (iRowsUpdated warehouse rows), NO_ROWS (no
        -- row on this list in any warehouse the item is stocked in — create
        -- it in Evolution), SUPERSEDED (a later change for the same item +
        -- list was due at the same time and won).
        dtAppliedAt     DATETIME2(0)   NULL,
        cApplyResult    VARCHAR(12)    NULL,
        iRowsUpdated    INT            NULL,
        cApplyNote      NVARCHAR(200)  NULL,
        CONSTRAINT PK__tb_SOPriceChange PRIMARY KEY CLUSTERED (idChange),
        CONSTRAINT FK__tb_SOPriceChange_Batch FOREIGN KEY (idBatch)
            REFERENCES [SOAssistant].dbo._tb_SOPriceBatch (idBatch) ON DELETE CASCADE,
        CONSTRAINT UQ__tb_SOPriceChange UNIQUE (idBatch, iPriceListID, iStockID),
        CONSTRAINT CK__tb_SOPriceChange_EnteredAs CHECK (cEnteredAs IN ('U', 'P')),
        CONSTRAINT CK__tb_SOPriceChange_Price CHECK (fNewPriceIncl > 0)
    );
    -- The price resolver's lookup (hot path: every customer / item pick):
    -- only changes not yet in Evolution, keyed like _etblPriceListPrices.
    CREATE INDEX IX__tb_SOPriceChange_Pending
        ON [SOAssistant].dbo._tb_SOPriceChange (iPriceListID, iStockID)
        INCLUDE (idBatch, fNewPriceExcl, fNewPriceIncl)
        WHERE dtAppliedAt IS NULL;
END;
GO

-- 2026-12-07: a new price can be typed incl OR excl VAT (like deals).
-- 'I': fNewPriceIncl is as typed, excl = incl less VAT (rounded down).
-- 'E': fNewPriceExcl is as typed and is written to Evolution exactly; incl =
-- excl plus VAT, 5 decimals rounded down (never more than the excl implies).
IF COL_LENGTH('[SOAssistant].dbo._tb_SOPriceChange', 'cInclExcl') IS NULL
    ALTER TABLE [SOAssistant].dbo._tb_SOPriceChange ADD cInclExcl CHAR(1) NOT NULL
        CONSTRAINT DF__tb_SOPriceChange_IE DEFAULT ('I')
        CONSTRAINT CK__tb_SOPriceChange_IE CHECK (cInclExcl IN ('I', 'E'));
GO

-- 2026-12-10: "Update Evolution on" — the day the batch is written to
-- Evolution, normally the last working day before the effective date, so
-- orders keyed in Evolution today for tomorrow's delivery are already on the
-- new price. NULL (batches before this) = the effective date. Until the
-- effective date the app keeps charging the OLD price for earlier deliveries
-- (from the apply log, per warehouse — _fn_SOCustomerPriceAsOf).
IF COL_LENGTH('[SOAssistant].dbo._tb_SOPriceBatch', 'dEvoDate') IS NULL
    ALTER TABLE [SOAssistant].dbo._tb_SOPriceBatch ADD dEvoDate DATE NULL;
GO

IF OBJECT_ID('[SOAssistant].dbo._tb_SOPriceApplyLog', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOPriceApplyLog (
        idLog           BIGINT IDENTITY(1,1) NOT NULL,
        idChange        INT          NOT NULL,
        idBatch         INT          NOT NULL,
        cStockCode      VARCHAR(20)  NOT NULL,
        cPriceListName  VARCHAR(50)  NOT NULL,
        cWhseCode       VARCHAR(20)  NOT NULL,     -- 'All' for warehouse 0
        fOldPriceExcl   FLOAT        NULL,         -- read BEFORE the update
        fOldPriceIncl   FLOAT        NULL,
        fNewPriceExcl   FLOAT        NOT NULL,     -- exactly what was written
        fNewPriceIncl   FLOAT        NOT NULL,
        dEffectiveDate  DATE         NOT NULL,
        dtAppliedAt     DATETIME2(0) NOT NULL,
        cAppliedBy      VARCHAR(50)  NOT NULL,
        CONSTRAINT PK__tb_SOPriceApplyLog PRIMARY KEY CLUSTERED (idLog)
    );
    CREATE INDEX IX__tb_SOPriceApplyLog_Change
        ON [SOAssistant].dbo._tb_SOPriceApplyLog (idChange);
END;
GO

-- Order lines charged a scheduled price before Evolution had it (the
-- order-line flag). Written by the app when the order saves.
IF OBJECT_ID('[SOAssistant].dbo._tb_SOPriceScheduledUse', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOPriceScheduledUse (
        idUse            INT IDENTITY(1,1) NOT NULL,
        idChange         INT            NOT NULL,
        idBatch          INT            NOT NULL,
        cOrderNum        VARCHAR(50)    NOT NULL,
        cCustomerAccount VARCHAR(50)    NOT NULL,
        cStockCode       VARCHAR(20)    NOT NULL,
        fQuantity        FLOAT          NOT NULL,
        fPriceIncl       DECIMAL(19, 5) NOT NULL,   -- the scheduled price charged
        dDeliveryDate    DATE           NULL,
        cUsername        VARCHAR(50)    NOT NULL,
        dtAt             DATETIME2(0)   NOT NULL
                         CONSTRAINT DF__tb_SOPriceScheduledUse_At DEFAULT (SYSDATETIME()),
        cWhseCode        VARCHAR(20)    NULL,       -- the order line's warehouse
        fOldPriceIncl    DECIMAL(19, 5) NULL,       -- Evolution's price in that warehouse when saved
        CONSTRAINT PK__tb_SOPriceScheduledUse PRIMARY KEY CLUSTERED (idUse)
    );
    CREATE INDEX IX__tb_SOPriceScheduledUse_Batch
        ON [SOAssistant].dbo._tb_SOPriceScheduledUse (idBatch);
    CREATE INDEX IX__tb_SOPriceScheduledUse_Order
        ON [SOAssistant].dbo._tb_SOPriceScheduledUse (cOrderNum);
END;
GO
-- Price Alerts: an invoiced line charged the wrong price, once a supervisor
-- has dealt with it (credit note raised / closed). Snapshot of the line and
-- the right price, so a later step can create the credit note from this app:
-- cStatus 'CREDIT_PENDING' (app to create it) -> 'CREDITED' + iCreditNoteID.
IF OBJECT_ID('[SOAssistant].dbo._tb_SOPriceInvoiceAlert', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOPriceInvoiceAlert (
        idAlert          INT IDENTITY(1,1) NOT NULL,
        iInvoiceLineID   INT            NOT NULL,   -- _btblInvoiceLines.idInvoiceLines
        iInvoiceID       INT            NOT NULL,   -- InvNum.AutoIndex (the archived sales order)
        cInvNumber       VARCHAR(50)    NOT NULL,
        cOrderNum        VARCHAR(50)    NOT NULL,
        iAccountID       INT            NOT NULL,
        cAccount         VARCHAR(50)    NOT NULL,
        iStockID         INT            NOT NULL,
        cStockCode       VARCHAR(20)    NOT NULL,
        iWarehouseID     INT            NOT NULL,
        fQuantity        FLOAT          NOT NULL,   -- invoiced (processed) qty
        fChargedIncl     DECIMAL(19, 5) NOT NULL,
        fChargedExcl     DECIMAL(19, 5) NOT NULL,
        fExpectedIncl    DECIMAL(19, 5) NOT NULL,
        fExpectedExcl    DECIMAL(19, 5) NOT NULL,
        fTaxRate         FLOAT          NOT NULL,
        fDiffIncl        DECIMAL(19, 2) NOT NULL,   -- qty x (charged - expected): > 0 overcharged
        idChange         INT            NULL,       -- the batch price it should have had
        idBatch          INT            NULL,
        cStatus          VARCHAR(20)    NOT NULL,   -- CREDITED / CLOSED / CREDIT_PENDING
        cCreditNoteNo    VARCHAR(50)    NULL,
        iCreditNoteID    INT            NULL,       -- set when this app creates the credit note
        cNote            VARCHAR(400)   NULL,
        cBy              VARCHAR(50)    NOT NULL,
        dtAt             DATETIME2(0)   NOT NULL
                         CONSTRAINT DF__tb_SOPriceInvoiceAlert_At DEFAULT (SYSDATETIME()),
        CONSTRAINT PK__tb_SOPriceInvoiceAlert PRIMARY KEY CLUSTERED (idAlert),
        CONSTRAINT UQ__tb_SOPriceInvoiceAlert_Line UNIQUE (iInvoiceLineID),
        CONSTRAINT CK__tb_SOPriceInvoiceAlert_Status
            CHECK (cStatus IN ('CREDITED', 'CLOSED', 'CREDIT_PENDING'))
    );
END;
GO
-- Added after the first build: the old price per order warehouse.
IF COL_LENGTH('[SOAssistant].dbo._tb_SOPriceScheduledUse', 'cWhseCode') IS NULL
    ALTER TABLE [SOAssistant].dbo._tb_SOPriceScheduledUse ADD cWhseCode VARCHAR(20) NULL;
IF COL_LENGTH('[SOAssistant].dbo._tb_SOPriceScheduledUse', 'fOldPriceIncl') IS NULL
    ALTER TABLE [SOAssistant].dbo._tb_SOPriceScheduledUse ADD fOldPriceIncl DECIMAL(19, 5) NULL;
GO

-- Approval (2026-11-17): a user with the "draft" right sends a batch for
-- approval (SUBMITTED); a user with the "approve" right schedules it
-- (may change prices first) or sends it back with a reason (-> DRAFT).
IF EXISTS (
    SELECT 1 FROM sys.check_constraints
    WHERE name = 'CK__tb_SOPriceBatch_Status'
      AND parent_object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOPriceBatch')
      AND OBJECT_DEFINITION(object_id) NOT LIKE '%SUBMITTED%'
)
BEGIN
    ALTER TABLE [SOAssistant].dbo._tb_SOPriceBatch DROP CONSTRAINT CK__tb_SOPriceBatch_Status;
    ALTER TABLE [SOAssistant].dbo._tb_SOPriceBatch ADD CONSTRAINT CK__tb_SOPriceBatch_Status
        CHECK (cStatus IN ('DRAFT', 'SUBMITTED', 'SCHEDULED', 'APPLIED', 'CANCELLED'));
END;
GO

-- The batch's history: SUBMITTED, WITHDRAWN, RETURNED (cNote = the reason),
-- EDITED (prices changed while awaiting approval), APPROVED (scheduled),
-- UNSCHEDULED, CANCELLED.
IF OBJECT_ID('[SOAssistant].dbo._tb_SOPriceBatchEvent', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOPriceBatchEvent (
        idEvent      INT IDENTITY(1,1) NOT NULL,
        idBatch      INT            NOT NULL,
        cEvent       VARCHAR(12)    NOT NULL,
        cBy          VARCHAR(50)    NOT NULL,
        dtAt         DATETIME2(0)   NOT NULL
                     CONSTRAINT DF__tb_SOPriceBatchEvent_At DEFAULT (SYSDATETIME()),
        cNote        NVARCHAR(400)  NULL,
        CONSTRAINT PK__tb_SOPriceBatchEvent PRIMARY KEY CLUSTERED (idEvent),
        CONSTRAINT FK__tb_SOPriceBatchEvent_Batch FOREIGN KEY (idBatch)
            REFERENCES [SOAssistant].dbo._tb_SOPriceBatch (idBatch) ON DELETE CASCADE
    );
    CREATE INDEX IX__tb_SOPriceBatchEvent_Batch
        ON [SOAssistant].dbo._tb_SOPriceBatchEvent (idBatch, idEvent);
END;
GO

-- The prices as SENT for approval (replaced on every send), so lines the
-- approver changed / added / removed show as "changed at approval, was X".
IF OBJECT_ID('[SOAssistant].dbo._tb_SOPriceBatchSubmitted', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOPriceBatchSubmitted (
        idBatch        INT            NOT NULL,
        iPriceListID   INT            NOT NULL,
        iStockID       INT            NOT NULL,
        cStockCode     VARCHAR(20)    NOT NULL,
        fNewPriceIncl  DECIMAL(19, 5) NOT NULL,
        CONSTRAINT PK__tb_SOPriceBatchSubmitted PRIMARY KEY CLUSTERED (idBatch, iPriceListID, iStockID),
        CONSTRAINT FK__tb_SOPriceBatchSubmitted_Batch FOREIGN KEY (idBatch)
            REFERENCES [SOAssistant].dbo._tb_SOPriceBatch (idBatch) ON DELETE CASCADE
    );
END;
GO

-- =============================================================================
-- 5b. VOLUME DISCOUNT CONTRACTS — deal loads (2026-11-17)
--
--   Customer / group / all-customer deals are loaded in the app as DEAL
--   LOADS: one or more contracts (targets) x item lines, each line a unit or
--   pack price (incl or excl) over an effective..expiry date range, or an
--   END of an item's deals. Same approval as price batches (draft -> sent
--   for approval -> approved, or sent back). APPROVING writes the load to
--   Evolution's contract tables straight away (_etblVDAR / _etblVDLnAR /
--   _etblVDLnLvlAR; Evolution honours the dates itself): a missing contract
--   is created, deals of the same item that overlap the new dates are ended,
--   moved, split or removed so only one deal per item applies on any day.
--   Every row written is logged in _tb_SODealWriteLog (old + new values).
--   Code: backend/services/deals.py.
--
--   _tb_SODealBatch          the load (default dates, incl/excl, status)
--   _tb_SODealBatchTarget    the contracts it loads into: CUSTOMER (Client
--                            DCLink), GROUP (CliClass IdCliClass), ALL (0)
--   _tb_SODealChange         one item line: SET (price over dEffDate..
--                            dExpDate) or END (no deal after dEffDate)
--   _tb_SODealBatchEvent     history (as _tb_SOPriceBatchEvent)
--   _tb_SODealBatchSubmitted the lines as sent for approval
--   _tb_SODealWriteLog       every Evolution row added / changed / removed
-- =============================================================================
IF OBJECT_ID('[SOAssistant].dbo._tb_SODealBatch', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SODealBatch (
        idBatch        INT IDENTITY(1,1) NOT NULL,
        cDescription   NVARCHAR(200)  NULL,
        dEffDate       DATE           NOT NULL,   -- default for new lines
        dExpDate       DATE           NOT NULL,
        cInclExcl      CHAR(1)        NOT NULL CONSTRAINT DF__tb_SODealBatch_IE DEFAULT ('I'),
        cStatus        VARCHAR(12)    NOT NULL CONSTRAINT DF__tb_SODealBatch_Status DEFAULT ('DRAFT'),
        cAdjustNote    NVARCHAR(400)  NULL,
        cCreatedBy     VARCHAR(50)    NOT NULL,
        dtCreatedAt    DATETIME2(0)   NOT NULL CONSTRAINT DF__tb_SODealBatch_Created DEFAULT (SYSDATETIME()),
        cUpdatedBy     VARCHAR(50)    NULL,
        dtUpdatedAt    DATETIME2(0)   NULL,
        cAppliedBy     VARCHAR(50)    NULL,
        dtAppliedAt    DATETIME2(0)   NULL,
        cCancelledBy   VARCHAR(50)    NULL,
        dtCancelledAt  DATETIME2(0)   NULL,
        CONSTRAINT PK__tb_SODealBatch PRIMARY KEY CLUSTERED (idBatch),
        CONSTRAINT CK__tb_SODealBatch_Status CHECK (cStatus IN ('DRAFT', 'SUBMITTED', 'APPLIED', 'CANCELLED')),
        CONSTRAINT CK__tb_SODealBatch_IE CHECK (cInclExcl IN ('I', 'E'))
    );
END;
GO
-- 2026-12-06: what a load does, so the editor shows and allows only that.
-- NULL = new deals; EDIT = change existing deals' price and / or dates
-- (PRICE / DATES: the first, separate versions, kept for older drafts);
-- END = stop them early; REMOVE = delete them from the contract.
IF COL_LENGTH('[SOAssistant].dbo._tb_SODealBatch', 'cKind') IS NULL
    ALTER TABLE [SOAssistant].dbo._tb_SODealBatch ADD cKind VARCHAR(8) NULL
        CONSTRAINT CK__tb_SODealBatch_Kind CHECK (cKind IN ('EDIT', 'PRICE', 'DATES', 'END', 'REMOVE'));
GO
-- A database that got the first version of the check (no EDIT): widen it.
IF EXISTS (SELECT 1 FROM [SOAssistant].sys.check_constraints
           WHERE name = 'CK__tb_SODealBatch_Kind' AND definition NOT LIKE '%EDIT%')
BEGIN
    ALTER TABLE [SOAssistant].dbo._tb_SODealBatch DROP CONSTRAINT CK__tb_SODealBatch_Kind;
    ALTER TABLE [SOAssistant].dbo._tb_SODealBatch ADD CONSTRAINT CK__tb_SODealBatch_Kind
        CHECK (cKind IN ('EDIT', 'PRICE', 'DATES', 'END', 'REMOVE'));
END;
GO

IF OBJECT_ID('[SOAssistant].dbo._tb_SODealBatchTarget', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SODealBatchTarget (
        idBatch      INT            NOT NULL,
        cTargetType  VARCHAR(10)    NOT NULL,
        iTargetID    INT            NOT NULL,   -- DCLink / IdCliClass / 0 (all)
        cCode        VARCHAR(50)    NULL,
        cName        NVARCHAR(100)  NULL,
        iSortOrder   INT            NOT NULL,
        CONSTRAINT PK__tb_SODealBatchTarget PRIMARY KEY CLUSTERED (idBatch, cTargetType, iTargetID),
        CONSTRAINT FK__tb_SODealBatchTarget_Batch FOREIGN KEY (idBatch)
            REFERENCES [SOAssistant].dbo._tb_SODealBatch (idBatch) ON DELETE CASCADE,
        CONSTRAINT CK__tb_SODealBatchTarget_Type CHECK (cTargetType IN ('CUSTOMER', 'GROUP', 'ALL'))
    );
END;
GO

IF OBJECT_ID('[SOAssistant].dbo._tb_SODealChange', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SODealChange (
        idChange       INT IDENTITY(1,1) NOT NULL,
        idBatch        INT            NOT NULL,
        iStockID       INT            NOT NULL,
        cStockCode     VARCHAR(20)    NOT NULL,
        cAction        CHAR(3)        NOT NULL,   -- SET / END
        dEffDate       DATE           NOT NULL,   -- SET: first day; END: last day valid
        dExpDate       DATE           NULL,       -- SET: last day valid
        cEnteredAs     CHAR(1)        NULL,       -- U unit / P pack
        cInclExcl      CHAR(1)        NULL,       -- I / E
        fEnteredPrice  DECIMAL(19, 5) NULL,
        fPackSize      DECIMAL(19, 4) NULL,
        -- The unit price written to Evolution (fPriceDisc), incl or excl as
        -- cInclExcl: as typed, or ROUNDDOWN(pack / pack size, 5).
        fUnitPrice     DECIMAL(19, 5) NULL,
        fTaxRate       DECIMAL(9, 4)  NULL,
        fAdjustPct     DECIMAL(9, 4)  NULL,       -- set when from "% off list"
        CONSTRAINT PK__tb_SODealChange PRIMARY KEY CLUSTERED (idChange),
        CONSTRAINT FK__tb_SODealChange_Batch FOREIGN KEY (idBatch)
            REFERENCES [SOAssistant].dbo._tb_SODealBatch (idBatch) ON DELETE CASCADE,
        CONSTRAINT UQ__tb_SODealChange UNIQUE (idBatch, iStockID, dEffDate),
        CONSTRAINT CK__tb_SODealChange_Action CHECK (cAction IN ('SET', 'END')),
        CONSTRAINT CK__tb_SODealChange_Set CHECK (cAction = 'END' OR
            (dExpDate >= dEffDate AND fUnitPrice > 0 AND cEnteredAs IN ('U', 'P') AND cInclExcl IN ('I', 'E')))
    );
END;
GO

IF OBJECT_ID('[SOAssistant].dbo._tb_SODealBatchEvent', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SODealBatchEvent (
        idEvent  INT IDENTITY(1,1) NOT NULL,
        idBatch  INT            NOT NULL,
        cEvent   VARCHAR(12)    NOT NULL,   -- SUBMITTED / WITHDRAWN / RETURNED / REVISED / EDITED / APPROVED / CANCELLED
        cBy      VARCHAR(50)    NOT NULL,
        dtAt     DATETIME2(0)   NOT NULL CONSTRAINT DF__tb_SODealBatchEvent_At DEFAULT (SYSDATETIME()),
        cNote    NVARCHAR(400)  NULL,
        CONSTRAINT PK__tb_SODealBatchEvent PRIMARY KEY CLUSTERED (idEvent),
        CONSTRAINT FK__tb_SODealBatchEvent_Batch FOREIGN KEY (idBatch)
            REFERENCES [SOAssistant].dbo._tb_SODealBatch (idBatch) ON DELETE CASCADE
    );
    CREATE INDEX IX__tb_SODealBatchEvent_Batch ON [SOAssistant].dbo._tb_SODealBatchEvent (idBatch, idEvent);
END;
GO

IF OBJECT_ID('[SOAssistant].dbo._tb_SODealBatchSubmitted', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SODealBatchSubmitted (
        idBatch     INT            NOT NULL,
        iStockID    INT            NOT NULL,
        dEffDate    DATE           NOT NULL,
        cStockCode  VARCHAR(20)    NOT NULL,
        cAction     CHAR(3)        NOT NULL,
        dExpDate    DATE           NULL,
        fUnitPrice  DECIMAL(19, 5) NULL,
        cInclExcl   CHAR(1)        NULL,
        CONSTRAINT PK__tb_SODealBatchSubmitted PRIMARY KEY CLUSTERED (idBatch, iStockID, dEffDate),
        CONSTRAINT FK__tb_SODealBatchSubmitted_Batch FOREIGN KEY (idBatch)
            REFERENCES [SOAssistant].dbo._tb_SODealBatch (idBatch) ON DELETE CASCADE
    );
END;
GO

-- 2026-12-07: the Evolution deal line a change is for (_etblVDLnAR.IDVDLn),
-- set when a contract's ticked deal is edited / stopped / deleted: only THAT
-- line is touched. NULL = the item's deals as a whole (new deals, "End their
-- deals"). (2026-12-11: moved here, AFTER _tb_SODealChange is created: it
-- sat above it, so a fresh database never got the column.)
IF COL_LENGTH('[SOAssistant].dbo._tb_SODealChange', 'iVDLnID') IS NULL
    ALTER TABLE [SOAssistant].dbo._tb_SODealChange ADD iVDLnID INT NULL;
GO

-- 2026-12-08: several lines per item in one load. A load that changes a
-- contract's existing deals has one line per TICKED DEAL (e.g. stop the
-- 09 Dec AND the 11-20 Dec deal of 120). iLineKey = the deal line it is for
-- (iVDLnID), 0 for an item-wide line (new deals, "End their deals"); it is
-- part of the unique key, so two lines of one item may share a date when
-- they are for different deals. A plain column, not a filtered index (no
-- special SET options needed on the app's connection). Idempotent.
IF COL_LENGTH('[SOAssistant].dbo._tb_SODealChange', 'iLineKey') IS NULL
    ALTER TABLE [SOAssistant].dbo._tb_SODealChange ADD iLineKey INT NOT NULL
        CONSTRAINT DF__tb_SODealChange_LineKey DEFAULT (0);
GO
UPDATE [SOAssistant].dbo._tb_SODealChange SET iLineKey = ISNULL(iVDLnID, 0)
WHERE iLineKey <> ISNULL(iVDLnID, 0);
GO
IF EXISTS (SELECT 1 FROM [SOAssistant].sys.key_constraints WHERE name = 'UQ__tb_SODealChange')
    ALTER TABLE [SOAssistant].dbo._tb_SODealChange DROP CONSTRAINT UQ__tb_SODealChange;
GO
IF NOT EXISTS (SELECT 1 FROM [SOAssistant].sys.key_constraints WHERE name = 'UQ__tb_SODealChange_Line')
    ALTER TABLE [SOAssistant].dbo._tb_SODealChange ADD CONSTRAINT UQ__tb_SODealChange_Line
        UNIQUE (idBatch, iStockID, dEffDate, iLineKey);
GO
-- The lines as sent for approval: the same key.
IF COL_LENGTH('[SOAssistant].dbo._tb_SODealBatchSubmitted', 'iLineKey') IS NULL
    ALTER TABLE [SOAssistant].dbo._tb_SODealBatchSubmitted ADD iLineKey INT NOT NULL
        CONSTRAINT DF__tb_SODealBatchSubmitted_LineKey DEFAULT (0);
GO
IF EXISTS (SELECT 1 FROM [SOAssistant].sys.index_columns IC
           JOIN [SOAssistant].sys.indexes I ON I.object_id = IC.object_id AND I.index_id = IC.index_id
           WHERE I.name = 'PK__tb_SODealBatchSubmitted'
             AND IC.object_id = OBJECT_ID('[SOAssistant].dbo._tb_SODealBatchSubmitted')
           GROUP BY I.name HAVING COUNT(*) = 3)
BEGIN
    ALTER TABLE [SOAssistant].dbo._tb_SODealBatchSubmitted DROP CONSTRAINT PK__tb_SODealBatchSubmitted;
    ALTER TABLE [SOAssistant].dbo._tb_SODealBatchSubmitted ADD CONSTRAINT PK__tb_SODealBatchSubmitted
        PRIMARY KEY CLUSTERED (idBatch, iStockID, dEffDate, iLineKey);
END;
GO

IF OBJECT_ID('[SOAssistant].dbo._tb_SODealWriteLog', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SODealWriteLog (
        idLog        BIGINT IDENTITY(1,1) NOT NULL,
        idBatch      INT            NULL,       -- NULL: a contract header edit
        idChange     INT            NULL,
        cTargetType  VARCHAR(10)    NOT NULL,
        iTargetID    INT            NOT NULL,
        cTargetCode  VARCHAR(50)    NULL,
        iContractID  INT            NOT NULL,   -- _etblVDAR.IDVD
        -- CONTRACT_NEW / CONTRACT_EDIT / ADD / END / MOVE / SPLIT / DELETE
        cAction      VARCHAR(14)    NOT NULL,
        iVDLnID      INT            NULL,       -- _etblVDLnAR.IDVDLn
        cStockCode   VARCHAR(20)    NULL,
        dOldEff      DATE           NULL,
        dOldExp      DATE           NULL,
        dNewEff      DATE           NULL,
        dNewExp      DATE           NULL,
        fOldPrice    FLOAT          NULL,
        fNewPrice    FLOAT          NULL,
        cInclExcl    CHAR(1)        NULL,
        cNote        NVARCHAR(400)  NULL,
        cBy          VARCHAR(50)    NOT NULL,
        dtAt         DATETIME2(0)   NOT NULL CONSTRAINT DF__tb_SODealWriteLog_At DEFAULT (SYSDATETIME()),
        CONSTRAINT PK__tb_SODealWriteLog PRIMARY KEY CLUSTERED (idLog)
    );
    CREATE INDEX IX__tb_SODealWriteLog_Batch ON [SOAssistant].dbo._tb_SODealWriteLog (idBatch);
    CREATE INDEX IX__tb_SODealWriteLog_Contract ON [SOAssistant].dbo._tb_SODealWriteLog (iContractID, idLog);
END;
GO

-- =============================================================================
-- Prop Docs (2026-12-10): the customer's Proposal Document behind a deal load
-- or price batch — a number and its PDFs (the worksheet, the signed copy, a
-- correction, an extension). Loads / batches LINK to a proposal (one
-- agreement often spans several loads); existing deal lines / list prices
-- can be linked later. A load / batch can't be sent for approval or approved
-- without one (services/proposals.require_proposal), except fixes the app
-- makes itself (cNoProposalReason). Files are never deleted: "removed" with
-- a reason, kept for the record.
-- =============================================================================
IF OBJECT_ID('[SOAssistant].dbo._tb_SOProposal', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOProposal (
        idProposal   INT IDENTITY(1,1) NOT NULL,
        cNumber      NVARCHAR(50)   NOT NULL,   -- the Prop Doc No
        cTitle       NVARCHAR(200)  NULL,
        cTargetType  VARCHAR(10)    NULL,       -- CUSTOMER / GROUP / PRICELIST (optional, for search)
        iTargetID    INT            NULL,
        cTargetCode  NVARCHAR(60)   NULL,
        dFrom        DATE           NULL,       -- the period agreed (optional)
        dTo          DATE           NULL,
        cNotes       NVARCHAR(1000) NULL,
        cCreatedBy   VARCHAR(50)    NOT NULL,
        dtCreatedAt  DATETIME2(0)   NOT NULL CONSTRAINT DF__tb_SOProposal_At DEFAULT (SYSDATETIME()),
        cUpdatedBy   VARCHAR(50)    NULL,
        dtUpdatedAt  DATETIME2(0)   NULL,
        CONSTRAINT PK__tb_SOProposal PRIMARY KEY CLUSTERED (idProposal)
    );
    CREATE INDEX IX__tb_SOProposal_Number ON [SOAssistant].dbo._tb_SOProposal (cNumber);
END;
GO

IF OBJECT_ID('[SOAssistant].dbo._tb_SOProposalFile', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOProposalFile (
        idFile          INT IDENTITY(1,1) NOT NULL,
        idProposal      INT            NOT NULL,
        cFileName       NVARCHAR(260)  NOT NULL,
        iSizeBytes      INT            NOT NULL,
        cSha256         CHAR(64)       NOT NULL,
        bData           VARBINARY(MAX) NOT NULL,   -- PDF only (checked on upload)
        cNote           NVARCHAR(200)  NULL,       -- e.g. "signed", "extension to 08/01/2027"
        cUploadedBy     VARCHAR(50)    NOT NULL,
        dtUploadedAt    DATETIME2(0)   NOT NULL CONSTRAINT DF__tb_SOProposalFile_At DEFAULT (SYSDATETIME()),
        bRemoved        BIT            NOT NULL CONSTRAINT DF__tb_SOProposalFile_Rem DEFAULT (0),
        cRemovedBy      VARCHAR(50)    NULL,
        dtRemovedAt     DATETIME2(0)   NULL,
        cRemovedReason  NVARCHAR(200)  NULL,
        CONSTRAINT PK__tb_SOProposalFile PRIMARY KEY CLUSTERED (idFile),
        CONSTRAINT FK__tb_SOProposalFile_P FOREIGN KEY (idProposal)
            REFERENCES [SOAssistant].dbo._tb_SOProposal (idProposal),
        CONSTRAINT UQ__tb_SOProposalFile_Sha UNIQUE (idProposal, cSha256)
    );
END;
GO

-- What a proposal backs: a deal load, a price batch, or (linked later) an
-- existing Evolution deal line / list price. Exactly one target per row.
IF OBJECT_ID('[SOAssistant].dbo._tb_SOProposalLink', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOProposalLink (
        idLink        INT IDENTITY(1,1) NOT NULL,
        idProposal    INT           NOT NULL,
        idDealBatch   INT           NULL,
        idPriceBatch  INT           NULL,
        iVDLnID       INT           NULL,       -- _etblVDLnAR.IDVDLn
        iPriceListID  INT           NULL,       -- with iStockID: a list price
        iStockID      INT           NULL,
        cLinkedBy     VARCHAR(50)   NOT NULL,
        dtLinkedAt    DATETIME2(0)  NOT NULL CONSTRAINT DF__tb_SOProposalLink_At DEFAULT (SYSDATETIME()),
        CONSTRAINT PK__tb_SOProposalLink PRIMARY KEY CLUSTERED (idLink),
        CONSTRAINT FK__tb_SOProposalLink_P FOREIGN KEY (idProposal)
            REFERENCES [SOAssistant].dbo._tb_SOProposal (idProposal),
        CONSTRAINT CK__tb_SOProposalLink_One CHECK (
            (CASE WHEN idDealBatch IS NULL THEN 0 ELSE 1 END)
          + (CASE WHEN idPriceBatch IS NULL THEN 0 ELSE 1 END)
          + (CASE WHEN iVDLnID IS NULL THEN 0 ELSE 1 END)
          + (CASE WHEN iPriceListID IS NULL THEN 0 ELSE 1 END) = 1
          AND (iPriceListID IS NULL OR iStockID IS NOT NULL))
    );
    CREATE INDEX IX__tb_SOProposalLink_P ON [SOAssistant].dbo._tb_SOProposalLink (idProposal);
    CREATE INDEX IX__tb_SOProposalLink_Deal ON [SOAssistant].dbo._tb_SOProposalLink (idDealBatch) WHERE idDealBatch IS NOT NULL;
    CREATE INDEX IX__tb_SOProposalLink_Price ON [SOAssistant].dbo._tb_SOProposalLink (idPriceBatch) WHERE idPriceBatch IS NOT NULL;
    CREATE INDEX IX__tb_SOProposalLink_Line ON [SOAssistant].dbo._tb_SOProposalLink (iVDLnID) WHERE iVDLnID IS NOT NULL;
    CREATE INDEX IX__tb_SOProposalLink_ListPrice ON [SOAssistant].dbo._tb_SOProposalLink (iPriceListID, iStockID) WHERE iPriceListID IS NOT NULL;
END;
GO

-- 2026-12-10: a link made by mistake can be taken off — with a reason, kept
-- on record (never deleted), by someone with the "proposals.unlink" right
-- (supervisors). Only a draft's link is simply deleted (nothing happened yet).
IF COL_LENGTH('[SOAssistant].dbo._tb_SOProposalLink', 'bRemoved') IS NULL
    ALTER TABLE [SOAssistant].dbo._tb_SOProposalLink ADD
        bRemoved        BIT            NOT NULL CONSTRAINT DF__tb_SOProposalLink_Rem DEFAULT (0),
        cRemovedBy      VARCHAR(50)    NULL,
        dtRemovedAt     DATETIME2(0)   NULL,
        cRemovedReason  NVARCHAR(200)  NULL;
GO

-- A load / batch made by the app itself (warehouse fix, PO fix) needs no
-- proposal: the reason is recorded instead.
IF COL_LENGTH('[SOAssistant].dbo._tb_SODealBatch', 'cNoProposalReason') IS NULL
    ALTER TABLE [SOAssistant].dbo._tb_SODealBatch ADD cNoProposalReason NVARCHAR(200) NULL;
GO
IF COL_LENGTH('[SOAssistant].dbo._tb_SOPriceBatch', 'cNoProposalReason') IS NULL
    ALTER TABLE [SOAssistant].dbo._tb_SOPriceBatch ADD cNoProposalReason NVARCHAR(200) NULL;
GO
-- Deal line -> the load that wrote it (Prop Doc lookup, item 6).
IF NOT EXISTS (SELECT 1 FROM [SOAssistant].sys.indexes WHERE name = 'IX__tb_SODealWriteLog_Line'
               AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SODealWriteLog'))
    CREATE INDEX IX__tb_SODealWriteLog_Line ON [SOAssistant].dbo._tb_SODealWriteLog (iVDLnID)
        INCLUDE (idBatch, cAction) WHERE iVDLnID IS NOT NULL;
GO

-- Price Alerts -> Broken Price-List Rows -> Fix (2026-11-18): a row whose
-- stored incl doesn't equal excl + VAT corrected straight in Evolution
-- (keep the excl and correct the incl, or the reverse). Old + new kept here.
IF OBJECT_ID('[SOAssistant].dbo._tb_SOPriceRowFixLog', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOPriceRowFixLog (
        idFix           INT IDENTITY(1,1) NOT NULL,
        iPriceListID    INT            NOT NULL,
        iStockID        INT            NOT NULL,
        iWarehouseID    INT            NOT NULL,
        cPriceListName  VARCHAR(50)    NOT NULL,
        cStockCode      VARCHAR(20)    NOT NULL,
        cWhseCode       VARCHAR(20)    NOT NULL,
        fOldExcl        FLOAT          NOT NULL,
        fOldIncl        FLOAT          NOT NULL,
        fNewExcl        FLOAT          NOT NULL,
        fNewIncl        FLOAT          NOT NULL,
        fTaxRate        FLOAT          NOT NULL,
        cKeep           VARCHAR(4)     NOT NULL,   -- EXCL / INCL: the side kept
        cBy             VARCHAR(50)    NOT NULL,
        dtAt            DATETIME2(0)   NOT NULL CONSTRAINT DF__tb_SOPriceRowFixLog_At DEFAULT (SYSDATETIME()),
        CONSTRAINT PK__tb_SOPriceRowFixLog PRIMARY KEY CLUSTERED (idFix)
    );
END;
GO

-- Pricing warehouses (2026-12-12, round 2 Phase 3): the warehouses the
-- pricing screens show and compare, and the MAIN one (the "current" price in
-- batches, the base of the warehouse-difference alerts). Read by
-- services/pricing_whse.py (cached 5 min); a missing / empty / invalid table
-- = 49 01.HOF_MAK (main) + 48 01.HOF_POL, exactly as before. Change it by hand
-- (exactly one MAIN). The apply procedure and _fn_SOCustomerPriceAsOf don't
-- use it: the procedure writes every warehouse the item is stocked in.
IF OBJECT_ID('[SOAssistant].dbo._tb_SOPricingWarehouse', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOPricingWarehouse (
        iWhseID   INT          NOT NULL,   -- WhseMst.WhseLink
        cRole     VARCHAR(8)   NOT NULL,   -- MAIN (one) / PRICING
        iSort     INT          NOT NULL CONSTRAINT DF__tb_SOPricingWarehouse_Sort DEFAULT (0),
        cBy       VARCHAR(50)  NULL,
        dtAt      DATETIME2(0) NOT NULL CONSTRAINT DF__tb_SOPricingWarehouse_At DEFAULT (SYSDATETIME()),
        CONSTRAINT PK__tb_SOPricingWarehouse PRIMARY KEY CLUSTERED (iWhseID),
        CONSTRAINT CK__tb_SOPricingWarehouse_Role CHECK (cRole IN ('MAIN', 'PRICING'))
    );
END;
GO
IF NOT EXISTS (SELECT 1 FROM [SOAssistant].dbo._tb_SOPricingWarehouse)
    INSERT INTO [SOAssistant].dbo._tb_SOPricingWarehouse (iWhseID, cRole, iSort, cBy)
    VALUES (49, 'MAIN', 1, 'soassistant_setup'), (48, 'PRICING', 2, 'soassistant_setup');
GO

-- Price Alerts -> Warehouse Prices: "the difference is intended" (2026-12-12).
-- One row per price list + item + the warehouse that differs from the main
-- one, with the prices as they were: the alert stays quiet while both prices
-- are still these, and comes back when either changes. Undone = bActive 0,
-- kept on record.
IF OBJECT_ID('[SOAssistant].dbo._tb_SOPriceWhseException', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOPriceWhseException (
        idException   INT IDENTITY(1,1) NOT NULL,
        iPriceListID  INT            NOT NULL,
        iStockID      INT            NOT NULL,
        cStockCode    VARCHAR(20)    NOT NULL,
        iMainWhseID   INT            NOT NULL,
        iOtherWhseID  INT            NOT NULL,
        fMainIncl     DECIMAL(19, 5) NOT NULL,   -- the prices when it was saved
        fOtherIncl    DECIMAL(19, 5) NOT NULL,
        fMainAlso     DECIMAL(19, 5) NULL,       -- a second price on duplicate rows
        fOtherAlso    DECIMAL(19, 5) NULL,
        cReason       NVARCHAR(400)  NOT NULL,
        cBy           VARCHAR(50)    NOT NULL,
        dtAt          DATETIME2(0)   NOT NULL CONSTRAINT DF__tb_SOPriceWhseException_At DEFAULT (SYSDATETIME()),
        bActive       BIT            NOT NULL CONSTRAINT DF__tb_SOPriceWhseException_Active DEFAULT (1),
        cUndoneBy     VARCHAR(50)    NULL,
        dtUndoneAt    DATETIME2(0)   NULL,
        CONSTRAINT PK__tb_SOPriceWhseException PRIMARY KEY CLUSTERED (idException)
    );
    CREATE INDEX IX__tb_SOPriceWhseException_Item
        ON [SOAssistant].dbo._tb_SOPriceWhseException (iPriceListID, iStockID, iOtherWhseID, bActive);
END;
GO

-- Price Alerts -> Warehouse Prices -> "Fix in Batch" (2026-12-14): the only
-- price list + item prices the fix batch may change, as JSON [[list, stock],
-- ...]. NULL = a normal batch. The editor and save_batch keep a fix batch to
-- these: no lists added or removed, no other items or lists priced.
IF COL_LENGTH('[SOAssistant].dbo._tb_SOPriceBatch', 'cFixScope') IS NULL
    ALTER TABLE [SOAssistant].dbo._tb_SOPriceBatch ADD cFixScope NVARCHAR(MAX) NULL;
GO

-- Price Alerts -> Warehouse Prices: "remove the warehouse from the item"
-- (2026-12-14). The app deletes what Evolution's "remove warehouse" deletes
-- (seen on live, item 427 / 01.HOF_POL): the item's _etblStockDetails,
-- _etblStockQtys and _etblStockCosts rows for the warehouse and its price
-- rows there on every price list. One row per removal; cSnapshot holds every
-- deleted row as JSON so a mistake can be put back.
IF OBJECT_ID('[SOAssistant].dbo._tb_SOItemWhseRemoval', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOItemWhseRemoval (
        idRemoval     INT IDENTITY(1,1) NOT NULL,
        iStockID      INT            NOT NULL,
        cStockCode    VARCHAR(20)    NOT NULL,
        iWhseID       INT            NOT NULL,
        cWhseCode     VARCHAR(20)    NOT NULL,
        iPriceRows    INT            NOT NULL,
        iPriceLists   INT            NOT NULL,
        cReason       NVARCHAR(400)  NOT NULL,
        cBy           VARCHAR(50)    NOT NULL,
        dtAt          DATETIME2(0)   NOT NULL CONSTRAINT DF__tb_SOItemWhseRemoval_At DEFAULT (SYSDATETIME()),
        cSnapshot     NVARCHAR(MAX)  NOT NULL,
        CONSTRAINT PK__tb_SOItemWhseRemoval PRIMARY KEY CLUSTERED (idRemoval)
    );
END;
GO

-- -----------------------------------------------------------------------------
-- _sp_SOApplyScheduledPrices — writes every DUE scheduled change to Evolution.
--
-- The 01:00 price-update script (zzPriceUpdates), reading our tables. The
-- UPDATE is the script's: same joins (a price row is updated only in the
-- warehouses the item is stocked in, every warehouse of the list), same
-- incl, excl worked out from that warehouse's VAT rate. Changes agreed
-- 2026-11-15:
--   1. The log is written BEFORE the update. The old script logged after
--      it, so its "old price" columns always held the new price.
--   2. Excl = incl less VAT, 5 decimals ROUNDED DOWN, and the log records
--      exactly what was written (the old update FLOORed to the cent while
--      its log ROUNDed: 18.88 written, 18.89 logged).
--   3. Catch-up: every change effective TODAY OR EARLIER that hasn't been
--      applied (was "= today", so a missed night was never applied). When
--      one item + list has several due, only the latest effective (then
--      latest scheduled) is written; the others are marked SUPERSEDED.
--   4. Applied changes are marked, not deleted — they are the price history.
--   Joins are on IDs (iStockID / iPriceListNameID) instead of code / name
--   text: the same rows, without the cross-database collation problem.
--
-- Safe to run any time, as often as you like: what's applied is never
-- applied again, and an app lock stops two runs overlapping. Run by:
--   * the SQL Agent job, daily 00:05 (template at the bottom of this file)
--   * the app on start-up (catches a missed night)
--   * a supervisor's "Apply now" on the Pricing tab
-- Returns one row: changes applied / no rows / superseded, rows updated.
-- -----------------------------------------------------------------------------
CREATE OR ALTER PROCEDURE dbo._sp_SOApplyScheduledPrices
    @AppliedBy VARCHAR(50)
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    DECLARE @today DATE = CAST(GETDATE() AS DATE);
    DECLARE @now DATETIME2(0) = SYSDATETIME();

    BEGIN TRANSACTION;

    DECLARE @lock INT;
    EXEC @lock = sp_getapplock @Resource = 'SOApplyScheduledPrices',
                               @LockMode = 'Exclusive', @LockOwner = 'Transaction',
                               @LockTimeout = 60000;
    IF @lock < 0
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR('Another price update is running. Try again in a minute.', 16, 1);
        RETURN;
    END;

    -- Due: scheduled, effective today or earlier, not yet applied.
    CREATE TABLE #due (
        idChange INT PRIMARY KEY, idBatch INT, iPriceListID INT, iStockID INT,
        fNewPriceIncl DECIMAL(19, 5), fNewPriceExcl DECIMAL(19, 5), cInclExcl CHAR(1),
        dEffectiveDate DATE, rn INT
    );
    INSERT INTO #due (idChange, idBatch, iPriceListID, iStockID, fNewPriceIncl, fNewPriceExcl, cInclExcl,
                      dEffectiveDate, rn)
    SELECT C.idChange, C.idBatch, C.iPriceListID, C.iStockID, C.fNewPriceIncl, C.fNewPriceExcl, C.cInclExcl,
           B.dEffectiveDate,
           ROW_NUMBER() OVER (PARTITION BY C.iPriceListID, C.iStockID
                              ORDER BY B.dEffectiveDate DESC, B.dtScheduledAt DESC, C.idChange DESC)
    FROM dbo._tb_SOPriceChange C
    JOIN dbo._tb_SOPriceBatch B ON B.idBatch = C.idBatch
    WHERE B.cStatus = 'SCHEDULED'
      -- Due on its "Update Evolution on" day (2026-12-10), else its effective date.
      AND COALESCE(B.dEvoDate, B.dEffectiveDate) <= @today
      AND C.dtAppliedAt IS NULL;

    -- Superseded: a later change for the same item + list wins.
    UPDATE C
    SET dtAppliedAt = @now, cApplyResult = 'SUPERSEDED', iRowsUpdated = 0,
        cApplyNote = LEFT(CONCAT('Replaced by batch ', W.idBatch, ' (effective ',
                                 CONVERT(VARCHAR(10), W.dEffectiveDate, 23), ')'), 200)
    FROM dbo._tb_SOPriceChange C
    JOIN #due D ON D.idChange = C.idChange AND D.rn > 1
    JOIN #due W ON W.iPriceListID = D.iPriceListID AND W.iStockID = D.iStockID AND W.rn = 1;
    DECLARE @superseded INT = @@ROWCOUNT;

    DELETE FROM #due WHERE rn > 1;

    -- 1. Log FIRST — the old price is still in the table.
    CREATE TABLE #logged (idChange INT NOT NULL);
    INSERT INTO dbo._tb_SOPriceApplyLog
        (idChange, idBatch, cStockCode, cPriceListName, cWhseCode,
         fOldPriceExcl, fOldPriceIncl, fNewPriceExcl, fNewPriceIncl,
         dEffectiveDate, dtAppliedAt, cAppliedBy)
    OUTPUT inserted.idChange INTO #logged (idChange)
    SELECT D.idChange, D.idBatch, STK.Code, PRNAM.cName, ISNULL(WH.Code, 'All'),
           PRIC.fExclPrice, PRIC.fInclPrice,
           -- Typed incl: excl = incl less this warehouse's VAT. Typed excl
           -- (2026-12-07): excl as typed, incl = excl plus VAT. Both 5 dp,
           -- rounded down.
           CASE WHEN D.cInclExcl = 'E' THEN D.fNewPriceExcl
                ELSE FLOOR((100 / (100 + TAX.TaxRate)) * D.fNewPriceIncl * 100000 + 0.0001) / 100000 END,
           CASE WHEN D.cInclExcl = 'E'
                THEN FLOOR(D.fNewPriceExcl * (100 + TAX.TaxRate) / 100 * 100000 + 0.0001) / 100000
                ELSE D.fNewPriceIncl END,
           D.dEffectiveDate, @now, @AppliedBy
    FROM [BA_00_LPD_CON].dbo._etblPriceListPrices PRIC
    JOIN [BA_00_LPD_CON].dbo.StkItem STK ON STK.StockLink = PRIC.iStockID
    JOIN [BA_00_LPD_CON].dbo._etblStockDetails DET
         ON DET.StockID = PRIC.iStockID AND DET.WhseID = PRIC.iWarehouseID
    LEFT JOIN [BA_00_LPD_CON].dbo.WhseMst WH ON WH.WhseLink = PRIC.iWarehouseID
    JOIN [BA_00_LPD_CON].dbo.TaxRate TAX ON TAX.idTaxRate = DET.TTInvID
    JOIN [BA_00_LPD_CON].dbo._etblPriceListName PRNAM ON PRNAM.IDPriceListName = PRIC.iPriceListNameID
    JOIN #due D ON D.iStockID = PRIC.iStockID AND D.iPriceListID = PRIC.iPriceListNameID;

    -- 2. The update (the script's UPDATE; excl now 5 dp, rounded down).
    UPDATE PRIC
    SET fInclPrice = CASE WHEN D.cInclExcl = 'E'
                          THEN FLOOR(D.fNewPriceExcl * (100 + TAX.TaxRate) / 100 * 100000 + 0.0001) / 100000
                          ELSE D.fNewPriceIncl END,
        fExclPrice = CASE WHEN D.cInclExcl = 'E' THEN D.fNewPriceExcl
                          ELSE FLOOR((100 / (100 + TAX.TaxRate)) * D.fNewPriceIncl * 100000 + 0.0001) / 100000 END
    FROM [BA_00_LPD_CON].dbo._etblPriceListPrices PRIC
    JOIN [BA_00_LPD_CON].dbo.StkItem STK ON STK.StockLink = PRIC.iStockID
    JOIN [BA_00_LPD_CON].dbo._etblStockDetails DET
         ON DET.StockID = PRIC.iStockID AND DET.WhseID = PRIC.iWarehouseID
    LEFT JOIN [BA_00_LPD_CON].dbo.WhseMst WH ON WH.WhseLink = PRIC.iWarehouseID
    JOIN [BA_00_LPD_CON].dbo.TaxRate TAX ON TAX.idTaxRate = DET.TTInvID
    JOIN [BA_00_LPD_CON].dbo._etblPriceListName PRNAM ON PRNAM.IDPriceListName = PRIC.iPriceListNameID
    JOIN #due D ON D.iStockID = PRIC.iStockID AND D.iPriceListID = PRIC.iPriceListNameID;
    DECLARE @rows INT = @@ROWCOUNT;

    -- 3. Mark the changes (instead of deleting them).
    UPDATE C
    SET dtAppliedAt  = @now,
        iRowsUpdated = ISNULL(L.n, 0),
        cApplyResult = CASE WHEN ISNULL(L.n, 0) > 0 THEN 'APPLIED' ELSE 'NO_ROWS' END,
        cApplyNote   = CASE WHEN ISNULL(L.n, 0) > 0 THEN NULL
                            ELSE N'No row on this price list in any warehouse the item is stocked in. Create it in Evolution.' END
    FROM dbo._tb_SOPriceChange C
    JOIN #due D ON D.idChange = C.idChange
    OUTER APPLY (SELECT COUNT(*) AS n FROM #logged G WHERE G.idChange = C.idChange) L;

    -- 4. A scheduled batch with nothing left to apply is APPLIED.
    UPDATE B
    SET cStatus = 'APPLIED', dtAppliedAt = @now, cAppliedBy = @AppliedBy
    FROM dbo._tb_SOPriceBatch B
    WHERE B.cStatus = 'SCHEDULED'
      AND COALESCE(B.dEvoDate, B.dEffectiveDate) <= @today
      AND NOT EXISTS (SELECT 1 FROM dbo._tb_SOPriceChange C
                      WHERE C.idBatch = B.idBatch AND C.dtAppliedAt IS NULL);

    COMMIT TRANSACTION;

    SELECT ChangesApplied    = (SELECT COUNT(DISTINCT idChange) FROM #logged),
           ChangesNoRows     = (SELECT COUNT(*) FROM #due D
                                WHERE NOT EXISTS (SELECT 1 FROM #logged G WHERE G.idChange = D.idChange)),
           ChangesSuperseded = @superseded,
           RowsUpdated       = @rows;
END;
GO

-- =============================================================================
-- 6. _fn_SOCustomerPriceAsOf(@asOf date)  (resolved price per customer × stock
--     — deal beats price list; Customer Deal beats Group Deal; a scheduled
--     price-list change (section 5a) beats the price list from its
--     effective date). The @asOf
--     parameter is the rep's session date — only deals whose effective window
--     straddles that date count. Replaces the old _vw_SOCustomerPrice view
--     (which hard-coded GETDATE() and so couldn't honour a future-dated
--     session). Inline TVF — optimizer treats it like a view, same plan.
-- =============================================================================
-- Drop the old view first; a function can't share its name.
IF OBJECT_ID('dbo._vw_SOCustomerPrice', 'V') IS NOT NULL
    DROP VIEW dbo._vw_SOCustomerPrice;
GO

CREATE OR ALTER FUNCTION dbo._fn_SOCustomerPriceAsOf (@asOf date)
RETURNS TABLE
AS RETURN (
    SELECT
        CL.Account,
        PR.PriceListName,
        PR.iStockID,
        PR.StockCode,
        PR.WhseCode,
        ExclPrice   = COALESCE(VD.fPriceDiscExcl, SP.fNewPriceExcl, PV.fNewPriceExcl, EA.fOldPriceExcl, PR.fExclPrice),
        InclPrice   = COALESCE(VD.fPriceDiscIncl, SP.fNewPriceIncl, PV.fNewPriceIncl, EA.fOldPriceIncl, PR.fInclPrice),
        PriceSource = CASE WHEN VD.StockCode IS NOT NULL
                           THEN VD.DealType ELSE 'Price List' END,
        -- Set when the price list price is a SCHEDULED change (Pricing tab)
        -- that Evolution doesn't have yet: the order line is flagged and
        -- the order recorded in _tb_SOPriceScheduledUse. NULL for deals.
        ScheduledChangeID = CASE WHEN VD.StockCode IS NULL THEN SP.idChange END,
        ScheduledBatchID  = CASE WHEN VD.StockCode IS NULL THEN SP.idBatch END,
        ScheduledFrom     = CASE WHEN VD.StockCode IS NULL THEN SP.dEffectiveDate END,
        -- Evolution already has a LATER price (written on its "Update
        -- Evolution on" day): this delivery gets the price before it; the
        -- batch and the date the new one starts (2026-12-10). NULL otherwise.
        EvoAheadBatchID = CASE WHEN VD.StockCode IS NULL AND SP.idChange IS NULL AND EA.idBatch IS NOT NULL
                               THEN EA.idBatch END,
        EvoAheadFrom    = CASE WHEN VD.StockCode IS NULL AND SP.idChange IS NULL AND EA.idBatch IS NOT NULL
                               THEN EA.dEffectiveDate END
    FROM [BA_00_LPD_CON].dbo.Client CL
    JOIN [SOAssistant].dbo._vw_SOPriceListPrices PR
          ON PR.iPriceListNameID = CL.iARPriceListNameID
    -- 2026-12-10: a batch written to Evolution BEFORE its effective date
    -- (its "Update Evolution on" day) that starts after this delivery date:
    -- Evolution is ahead. The first such batch's OLD price in this
    -- warehouse (logged just before the update) is the price for this
    -- delivery... (EA). Only batches with an earlier update day; the status
    -- index seeks (cStatus, dEffectiveDate), then the change and its log by key.
    OUTER APPLY (
        SELECT TOP 1 B.idBatch, B.dEffectiveDate, C.dtAppliedAt,
               CAST(L.fOldPriceExcl AS DECIMAL(19, 5)) AS fOldPriceExcl,
               CAST(L.fOldPriceIncl AS DECIMAL(19, 5)) AS fOldPriceIncl
        FROM [SOAssistant].dbo._tb_SOPriceBatch B
        JOIN [SOAssistant].dbo._tb_SOPriceChange C
             ON C.idBatch = B.idBatch AND C.iPriceListID = PR.iPriceListNameID AND C.iStockID = PR.iStockID
        JOIN [SOAssistant].dbo._tb_SOPriceApplyLog L
             ON L.idChange = C.idChange AND L.cWhseCode = PR.WhseCode COLLATE DATABASE_DEFAULT
        WHERE B.cStatus IN ('SCHEDULED', 'APPLIED')
          AND B.dEffectiveDate > @asOf
          AND B.dEvoDate < B.dEffectiveDate
          AND C.cApplyResult = 'APPLIED'
        ORDER BY B.dEffectiveDate, C.idChange
    ) EA
    -- ...unless another batch's price starts on or before this delivery and
    -- was due in the same update (or later) — e.g. a Friday price replaced in
    -- Evolution by Monday's on the same Friday run (SUPERSEDED): that one (PV).
    OUTER APPLY (
        SELECT TOP 1 C.fNewPriceExcl, C.fNewPriceIncl
        FROM [SOAssistant].dbo._tb_SOPriceChange C
        JOIN [SOAssistant].dbo._tb_SOPriceBatch B ON B.idBatch = C.idBatch
        WHERE EA.idBatch IS NOT NULL
          AND C.iPriceListID = PR.iPriceListNameID AND C.iStockID = PR.iStockID
          AND B.cStatus IN ('SCHEDULED', 'APPLIED')
          AND B.dEffectiveDate <= @asOf
          AND C.cApplyResult IN ('APPLIED', 'SUPERSEDED')
          AND C.dtAppliedAt >= EA.dtAppliedAt
        ORDER BY B.dEffectiveDate DESC, B.dtScheduledAt DESC, C.idChange DESC
    ) PV
    -- A scheduled price-list change effective on or before the DELIVERY
    -- date (@asOf) but not yet written to Evolution (that happens on the
    -- effective date): an order captured on the 13th for delivery on the
    -- 16th gets the price agreed from the 16th. Latest effective wins.
    -- Tiny table, filtered index on (iPriceListID, iStockID).
    OUTER APPLY (
        SELECT TOP 1 C.idChange, C.idBatch, C.fNewPriceExcl, C.fNewPriceIncl, B.dEffectiveDate
        FROM [SOAssistant].dbo._tb_SOPriceChange C
        JOIN [SOAssistant].dbo._tb_SOPriceBatch B ON B.idBatch = C.idBatch
        WHERE C.iPriceListID = PR.iPriceListNameID
          AND C.iStockID     = PR.iStockID
          AND C.dtAppliedAt IS NULL
          AND B.cStatus = 'SCHEDULED'
          AND B.dEffectiveDate <= @asOf
        ORDER BY B.dEffectiveDate DESC, B.dtScheduledAt DESC, C.idChange DESC
    ) SP
    OUTER APPLY (
        SELECT TOP 1 DealType, StockCode, fPriceDiscExcl, fPriceDiscIncl
        FROM [SOAssistant].dbo._vw_SOActiveDeals AD
        WHERE AD.DCLink   = CL.DCLink
          AND AD.iStockID = PR.iStockID
          -- Both bounds inclusive: dEffDate is the first day valid, dExpDate
          -- the last day valid. A deal effective Aug 17 and expiring Oct 11
          -- is honoured on both Aug 17 and Oct 11 — matches Evolution's UI
          -- convention and the rep's expectation.
          AND AD.dEffDate <= @asOf
          AND AD.dExpDate >= @asOf
        -- Customer deal before group deal; when two lines of one level
        -- overlap (Evolution allows it), the one that started last wins,
        -- then the newest line. 2026-12-07: Evolution charges the FIRST line
        -- of two with the same dates; kept on the newest on purpose (the
        -- business wants the last one loaded to win).
        ORDER BY CASE AD.DealType WHEN 'Customer Deal' THEN 1 ELSE 2 END,
                 AD.dEffDate DESC, AD.iVDLnID DESC
    ) VD
);
GO

-- =============================================================================
-- 7. _vw_SOCustomers  (customer list keyed by route)
-- =============================================================================
CREATE OR ALTER VIEW dbo._vw_SOCustomers AS
SELECT
    LTRIM(RTRIM(c.Account))  AS AccountCode,
    c.Name                   AS CustomerName,
    c.ulARRoute              AS Route,
    c.DCLink                 AS DCLink       -- credit view joins on this
FROM [BA_00_LPD_CON].dbo.Client c
WHERE ISNULL(c.On_Hold, 0) = 0;
GO

-- =============================================================================
-- 8. _vw_SOInventory  (one row per stock+warehouse)
--     Notes:
--     • LEFT JOIN _etblUnits  → items without a UOM (e.g. code '180') still appear.
--     • LEFT JOIN TaxRate     → items with no default tax still appear.
--     • QTY join has both StockID + WhseID → correct QtyOnHand per warehouse,
--       no row multiplication (removes need for DISTINCT).
-- =============================================================================
CREATE OR ALTER VIEW dbo._vw_SOInventory AS
SELECT
    STK.Code            AS StockCode,
    STK.Description_1   AS StockDesc,
    ISNULL(STK.ulIIPerCrate, 1) AS PackSize,
    STK.bUOMItem        AS IsUomItem,
    STK.WhseItem        AS IsWhseItem,
    CASE WHEN STK.bUOMItem = 1 THEN ISNULL(UOM.cUnitCode, '') ELSE '' END AS Uom,
    TAX.idTaxRate       AS DefaultTaxTypeId,
    STK.ulIIMainCategory AS Category,
    WH.WhseLink         AS WhseId,
    WH.Code             AS WhseCode,
    ISNULL(QTY.QtyOnHand, 0) AS QtyOnHand
FROM [BA_00_LPD_CON].dbo.StkItem STK
JOIN [BA_00_LPD_CON].dbo._etblStockDetails DET
        ON DET.StockID = STK.StockLink
LEFT JOIN [BA_00_LPD_CON].dbo._etblUnits UOM
        ON UOM.idUnits = STK.iUOMDefSellUnitID
LEFT JOIN [BA_00_LPD_CON].dbo.TaxRate TAX
        ON TAX.idTaxRate = DET.TTInvID
JOIN [BA_00_LPD_CON].dbo.WhseMst WH
        ON WH.WhseLink = DET.WhseID
       AND WH.WhseLink NOT IN (38, 78)            -- exclude master and assets warehouse
LEFT JOIN [BA_00_LPD_CON].dbo._etblStockQtys QTY
        ON QTY.StockID = STK.StockLink
       AND QTY.WhseID  = DET.WhseID     -- prevents cartesian multiplication
WHERE STK.ItemActive = 1
  AND DET.WhseID > 0
  AND STK.ServiceItem = 0;
GO

-- =============================================================================
-- 9. _vw_SOPriceListPrices  (one row per stock × warehouse × price list)
--     Filter fExclPrice > 0 so unpriced list entries don't surface a "zero
--     price" to the resolver.
-- =============================================================================
CREATE OR ALTER VIEW dbo._vw_SOPriceListPrices AS
SELECT
    PR.iStockID,
    PR.iPriceListNameID,
    PN.cName             AS PriceListName,
    STK.Code             AS StockCode,
    WH.Code              AS WhseCode,
    PR.fExclPrice,
    PR.fInclPrice
FROM [BA_00_LPD_CON].dbo._etblPriceListPrices PR
JOIN [BA_00_LPD_CON].dbo._etblPriceListName PN ON PN.IDPriceListName = PR.iPriceListNameID
JOIN [BA_00_LPD_CON].dbo.StkItem STK           ON STK.StockLink      = PR.iStockID
JOIN [BA_00_LPD_CON].dbo.WhseMst WH            ON WH.WhseLink        = PR.iWarehouseID
WHERE PR.fExclPrice > 0;
GO

-- =============================================================================
-- 10. _vw_SOProjects
-- =============================================================================
CREATE OR ALTER VIEW dbo._vw_SOProjects AS
SELECT
    LTRIM(RTRIM(ProjectCode))  AS ProjectCode,
    LTRIM(RTRIM(ProjectName))  AS ProjectName
FROM [BA_00_LPD_CON].dbo.Project
WHERE ActiveProject = 1;
GO

-- =============================================================================
-- 11. _vw_SORoute  (routes come from Client master data, not transactions)
--     Deliveries screen's route picker uses this — "routes actually in
--     use" is the right semantic there. For the Customer Sales History
--     maintenance modal, use _vw_SORouteOptions below instead, which
--     includes defined-but-unused options (e.g. a brand-new INACTIVE
--     route before any customers have been assigned to it).
-- =============================================================================
CREATE OR ALTER VIEW dbo._vw_SORoute AS
SELECT DISTINCT ulARRoute AS Route
FROM [BA_00_LPD_CON].dbo.Client
WHERE ulARRoute IS NOT NULL
  AND LTRIM(RTRIM(ulARRoute)) <> '';
GO

-- =============================================================================
-- 11b. _vw_SORouteOptions  (every route option defined in Evolution's user-
--      dict, including unassigned ones). Powers the dropdown in the
--      Customer Sales History maintenance modal. Evolution stores the
--      option list as a single semi-colon-separated string in
--      _rtblUserDict.cLookupOptions — STRING_SPLIT turns it into one row
--      per option so the frontend consumes the same shape as every other
--      lookup view. Empty trimmed values are filtered out.
--      Requires SQL Server 2016+ (STRING_SPLIT).
-- =============================================================================
CREATE OR ALTER VIEW dbo._vw_SORouteOptions AS
SELECT LTRIM(RTRIM(value)) AS Route
FROM [BA_00_LPD_CON].dbo._rtblUserDict
CROSS APPLY STRING_SPLIT(cLookupOptions, ';')
WHERE cTableName = 'CLIENT'
  AND cFieldName = 'ulARRoute'
  AND LTRIM(RTRIM(value)) <> '';
GO

-- =============================================================================
-- 11c. _vw_SOTelesaleOptions  (every telesales-rep option defined in the
--      Evolution user-dict). Same pattern as _vw_SORouteOptions.
-- =============================================================================
CREATE OR ALTER VIEW dbo._vw_SOTelesaleOptions AS
SELECT LTRIM(RTRIM(value)) AS Telesale
FROM [BA_00_LPD_CON].dbo._rtblUserDict
CROSS APPLY STRING_SPLIT(cLookupOptions, ';')
WHERE cTableName = 'CLIENT'
  AND cFieldName = 'ulARTelesalesRep'
  AND LTRIM(RTRIM(value)) <> '';
GO

-- =============================================================================
-- 11d. _vw_SOSalesRep  (full SalesRep master — needed for the maintenance
--      modal so the user can assign a customer to any defined rep,
--      including a new INACTIVE one). The Analytics screen separately
--      uses MAX(REP.Code) for its labels — this view is purely for the
--      dropdown data source.
-- =============================================================================
CREATE OR ALTER VIEW dbo._vw_SOSalesRep AS
SELECT idSalesRep AS Id, Code AS SalesRep, Name AS RepName
FROM [BA_00_LPD_CON].dbo.SalesRep;
GO

-- =============================================================================
-- 11e. _vw_SOCategoryOptions  (every category option defined in the
--      Evolution user-dict for StkItem.ulIIMainCategory). Powers the
--      category dropdown in the target form. Same STRING_SPLIT pattern
--      as _vw_SORouteOptions / _vw_SOTelesaleOptions — one row per
--      option, trimmed, blank values filtered out.
-- =============================================================================
CREATE OR ALTER VIEW dbo._vw_SOCategoryOptions AS
SELECT LTRIM(RTRIM(value)) AS Category
FROM [BA_00_LPD_CON].dbo._rtblUserDict
CROSS APPLY STRING_SPLIT(cLookupOptions, ';')
WHERE cTableName = 'STKITEM'
  AND cFieldName = 'ulIIMainCategory'
  AND LTRIM(RTRIM(value)) <> '';
GO

-- =============================================================================
-- 11f. _vw_SOCorporateGroups  (the corporate groups: every option of the
--      Evolution user-dict for Client.ulARCorpGroup except 'Non Corporate').
--      A customer is corporate when its ulARCorpGroup is one of these: Sales
--      Order Entry / Order Import are limited to them (routers/lookups.py,
--      CORPORATE_GROUP_SQL). A group added to the dropdown in Evolution
--      (e.g. 'WW' for Woolworths) counts at once, with no code change.
--      Same STRING_SPLIT pattern as _vw_SOCategoryOptions.
-- =============================================================================
CREATE OR ALTER VIEW dbo._vw_SOCorporateGroups AS
SELECT LTRIM(RTRIM(value)) AS CorpGroup
FROM [BA_00_LPD_CON].dbo._rtblUserDict
CROSS APPLY STRING_SPLIT(cLookupOptions, ';')
WHERE cTableName = 'CLIENT'
  AND cFieldName = 'ulARCorpGroup'
  AND LTRIM(RTRIM(value)) <> ''
  AND LTRIM(RTRIM(value)) <> 'Non Corporate';
GO

-- =============================================================================
-- 12. _vw_SOSalesOrderConfig  (single-row tenant config)
--     Mirrors Evolution's OrdersDf.bForceExtOrderNum so the app can read the
--     Evolution-admin-controlled setting and force / allow blank External
--     Order on sales orders accordingly.
-- =============================================================================
CREATE OR ALTER VIEW dbo._vw_SOSalesOrderConfig AS
SELECT TOP 1
    CAST(ISNULL(bForceExtOrderNum, 0) AS bit) AS ForceExtOrderNum
FROM [BA_00_LPD_CON].dbo.OrdersDf
WHERE DefaultCounter = 1;
GO

-- =============================================================================
-- 13. _vw_SOSeasonalFactors  (per stock × calendar year × month, MonthAvg /
--     AnnualAvg = seasonality multiplier used by the suggestion algorithm)
-- =============================================================================
CREATE OR ALTER VIEW dbo._vw_SOSeasonalFactors AS
SELECT
    MT.StockId,
    MT.CalYear,
    MT.YearMonth,
    MT.MonthAvg,
    ZZ.AnnualAvg,
    MT.MonthAvg / ZZ.AnnualAvg AS SeasonalFactor
FROM
(
    SELECT
        StockId,
        StockCode   AS MTStockCode,
        CalYear,
        YearMonth,
        ROUND(AVG(Quantity), 2) AS MonthAvg
    FROM [BA_00_LPD_CON].dbo.ZZSalesWeekly
    GROUP BY StockId, StockCode, CalYear, YearMonth
) MT
JOIN
(
    SELECT
        StockId AS ZZStockId,
        StockCode,
        CalYear AS ZZCalYear,
        ROUND(AVG(Quantity), 2) AS AnnualAvg
    FROM [BA_00_LPD_CON].dbo.ZZSalesWeekly
    GROUP BY StockId, StockCode, CalYear
) ZZ
    ON MT.StockId = ZZ.ZZStockId
   AND MT.CalYear = ZZ.ZZCalYear
WHERE ZZ.AnnualAvg > 0;
GO

-- =============================================================================
-- 14. _vw_SOSettlementTerms
-- =============================================================================
CREATE OR ALTER VIEW dbo._vw_SOSettlementTerms AS
SELECT
    iTermID,
    cCode         AS Code,
    cDescription  AS Description
FROM [BA_00_LPD_CON].dbo._etblTerms
WHERE iModule = 0;
GO

-- =============================================================================
-- 15. _vw_SOTaxTypes
-- =============================================================================
CREATE OR ALTER VIEW dbo._vw_SOTaxTypes AS
SELECT
    idTaxRate      AS Id,
    Code,
    Description,
    TaxRate        AS Rate
FROM [BA_00_LPD_CON].dbo.TaxRate
WHERE bActiveTaxType = 1;
GO

-- =============================================================================
-- 16. _vw_SOWarehouses
-- =============================================================================
CREATE OR ALTER VIEW dbo._vw_SOWarehouses AS
SELECT
    WhseLink,
    Code,
    Name  AS Description
FROM [BA_00_LPD_CON].dbo.WhseMst
WHERE UPPER(Code) <> 'MSTR'
  AND ISNULL(Name, '') NOT LIKE 'Master%';
GO


-- =============================================================================
-- Tables
-- =============================================================================

-- -----------------------------------------------------------------------------
-- _tb_SOOrderAssistantAudit  (existing — audit log for every sales-order
-- action the app places into Evolution). Shape must match the production
-- table currently in [BA_00_LPD_CON] so a one-time INSERT ... SELECT can
-- migrate rows across without re-mapping columns.
-- -----------------------------------------------------------------------------
IF OBJECT_ID('[SOAssistant].dbo._tb_SOOrderAssistantAudit', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOOrderAssistantAudit (
        idSOAppAudit       BIGINT IDENTITY(1,1) NOT NULL,
        iInvNumAutoIndex   INT            NULL,
        cOrderNum          VARCHAR(20)    NOT NULL,
        cAction            VARCHAR(16)    NOT NULL,
        iDocVersion        INT            NULL,
        iAgentID           INT            NULL,
        cUsername          VARCHAR(64)    NOT NULL,
        cCustomerAccount   VARCHAR(20)    NULL,
        fOrderTotalIncl    DECIMAL(18, 4) NULL,
        cAppVersion        VARCHAR(32)    NULL,
        dtActionAt         DATETIME2(7)   NOT NULL
            CONSTRAINT DF_SOOrderAssistantAudit_dt DEFAULT (sysdatetime()),
        -- Screen that performed the action: ORDER_ASSISTANT or
        -- SALES_ORDER_ENTRY (UNKNOWN = stale client). Same column name +
        -- values as _tb_SOCustomerContactLog.cSourceApp. NULL on
        -- RESCHEDULE / CANCEL rows; older CREATE / UPDATE rows are
        -- backfilled further down.
        cSourceApp         VARCHAR(32)    NULL,
        CONSTRAINT PK_SOOrderAssistantAudit PRIMARY KEY CLUSTERED (idSOAppAudit)
    );
END;
GO

-- Idempotent migration: adds cSourceApp to pre-existing deployments.
IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE name = 'cSourceApp'
      AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOOrderAssistantAudit')
)
BEGIN
    ALTER TABLE [SOAssistant].dbo._tb_SOOrderAssistantAudit
        ADD cSourceApp VARCHAR(32) NULL;
END;
GO

-- -----------------------------------------------------------------------------
-- _tb_SOCustomerContactLog  (new — one row per contact attempt an agent
-- makes with a customer; multiple rows per customer per day are expected,
-- latest wins for dropdown dot colouring).
--
-- Outcomes:
--   PLACED      — order was placed (written by the order-save path, not
--                 the modal — PLACED customers never see the modal).
--   NO_ORDER    — customer did not want / need to order today.
--   WRITTEN_ORDER — customer sent a written order (email / paper) that is
--                 keyed in manually instead of through the assistant.
--   CALLBACK    — customer asked to be called back (optional dFollowUpDate).
--   NO_ANSWER   — call went to voicemail / no answer.
--   REFUSED     — refused, on stop, closed, or similar hard-stop.
--
-- "Opened by mistake" is NOT a stored outcome — the modal lets the agent
-- escape without writing a row, so the dropdown dot stays red.
--
-- cSourceApp — screen that wrote the row: ORDER_ASSISTANT or
-- SALES_ORDER_ENTRY (UNKNOWN = stale client). Rows written before
-- 2026-11-06 carried the legacy value 'SO_ASSISTANT'; the backfill further
-- down relabels them ORDER_ASSISTANT.
-- -----------------------------------------------------------------------------
IF OBJECT_ID('[SOAssistant].dbo._tb_SOCustomerContactLog', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOCustomerContactLog (
        idContactLog       BIGINT IDENTITY(1,1) NOT NULL,
        dCallDate          DATE           NOT NULL,
        -- The delivery date the rep was prepping for in the session when
        -- this row was written. Can lag dCallDate by a day or two when the
        -- rep is planning tomorrow's deliveries today. The Deliveries
        -- report filters by this column so a NO_ORDER logged on 27 Oct for
        -- a 28 Oct delivery lists under "28 Oct" where it belongs. NULL
        -- for pre-feature rows (October 2026); dropdown-dot queries still
        -- key off dCallDate so they stay about "today's work".
        dDeliveryDate      DATE           NULL,
        cRouteCode         VARCHAR(32)    NULL,
        iCustomerDCLink    INT            NOT NULL,
        cCustomerAccount   VARCHAR(20)    NOT NULL,
        cOutcome           VARCHAR(16)    NOT NULL,
        cNote              NVARCHAR(200)  NULL,
        dFollowUpDate      DATE           NULL,
        cOrderNum          VARCHAR(20)    NULL,
        iInvNumAutoIndex   INT            NULL,
        iAgentID           INT            NULL,
        cUsername          VARCHAR(64)    NOT NULL,
        cSourceApp         VARCHAR(32)    NOT NULL,
        cAppVersion        VARCHAR(32)    NULL,
        dtCreatedAt        DATETIME2(7)   NOT NULL
            CONSTRAINT DF_SOCustomerContactLog_dt DEFAULT (sysdatetime()),
        CONSTRAINT PK_SOCustomerContactLog PRIMARY KEY CLUSTERED (idContactLog),
        CONSTRAINT CK_SOCustomerContactLog_Outcome CHECK
            (cOutcome IN ('PLACED','NO_ORDER','WRITTEN_ORDER','CALLBACK','NO_ANSWER','REFUSED'))
    );
END;
GO

-- Rebuild CK_SOCustomerContactLog_Outcome on pre-existing deployments so
-- it accepts WRITTEN_ORDER. Acts only while the current definition lacks
-- it, so re-running the script is a no-op.
IF EXISTS (
    SELECT 1 FROM sys.check_constraints
    WHERE name = 'CK_SOCustomerContactLog_Outcome'
      AND parent_object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOCustomerContactLog')
      AND OBJECT_DEFINITION(object_id) NOT LIKE '%WRITTEN[_]ORDER%'
)
BEGIN
    ALTER TABLE [SOAssistant].dbo._tb_SOCustomerContactLog
        DROP CONSTRAINT CK_SOCustomerContactLog_Outcome;
    ALTER TABLE [SOAssistant].dbo._tb_SOCustomerContactLog
        ADD CONSTRAINT CK_SOCustomerContactLog_Outcome CHECK
            (cOutcome IN ('PLACED','NO_ORDER','WRITTEN_ORDER','CALLBACK','NO_ANSWER','REFUSED'));
END;
GO

-- Idempotent migration: adds dDeliveryDate to pre-existing deployments.
-- SQL Server ALTER TABLE ADD always appends to the physical row, so on
-- existing installs this lands at the end rather than next to dCallDate
-- as in the fresh CREATE above — cosmetic only, every query is named.
IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE name = 'dDeliveryDate'
      AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOCustomerContactLog')
)
BEGIN
    ALTER TABLE [SOAssistant].dbo._tb_SOCustomerContactLog
        ADD dDeliveryDate DATE NULL;
END;
GO

-- Supporting index: the dropdown dot query asks for all of today's outcomes
-- for a single route. Date-first ordering keeps that lookup cheap.
IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = 'IX_SOCustomerContactLog_RouteDate'
      AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOCustomerContactLog')
)
BEGIN
    CREATE INDEX IX_SOCustomerContactLog_RouteDate
        ON [SOAssistant].dbo._tb_SOCustomerContactLog (dCallDate, cRouteCode)
        INCLUDE (iCustomerDCLink, cOutcome, dtCreatedAt);
END;
GO

-- -----------------------------------------------------------------------------
-- _tb_SOCustomerAssignmentAudit  (one row per maintenance edit of a
-- customer's route / telesales / sales rep via the Customer Sales
-- History screen's Edit modal). Append-only; before/after columns per
-- field so you can see exactly what changed and who did it. Nulls on the
-- prev-* columns mean the previous value was blank/NULL in Client.
-- -----------------------------------------------------------------------------
IF OBJECT_ID('[SOAssistant].dbo._tb_SOCustomerAssignmentAudit', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOCustomerAssignmentAudit (
        idAssignmentAudit  BIGINT IDENTITY(1,1) NOT NULL,
        iCustomerDCLink    INT            NOT NULL,
        cCustomerAccount   VARCHAR(20)    NOT NULL,
        cPrevRoute         VARCHAR(64)    NULL,
        cNewRoute          VARCHAR(64)    NULL,
        cPrevTelesale      VARCHAR(64)    NULL,
        cNewTelesale       VARCHAR(64)    NULL,
        iPrevSalesRepId    INT            NULL,
        iNewSalesRepId     INT            NULL,
        cPrevSalesRepCode  VARCHAR(64)    NULL,
        cNewSalesRepCode   VARCHAR(64)    NULL,
        -- On-hold flag before/after the edit (Client.On_Hold). NULL on
        -- pre-feature rows written before this column was added.
        bPrevOnHold        BIT            NULL,
        bNewOnHold         BIT            NULL,
        cUsername          VARCHAR(64)    NOT NULL,
        cAppVersion        VARCHAR(32)    NULL,
        cNote              NVARCHAR(200)  NULL,
        dtActionAt         DATETIME2(7)   NOT NULL
            CONSTRAINT DF_SOCustomerAssignmentAudit_dt DEFAULT (sysdatetime()),
        CONSTRAINT PK_SOCustomerAssignmentAudit PRIMARY KEY CLUSTERED (idAssignmentAudit)
    );
END;
GO

-- Idempotent migration: adds bPrevOnHold + bNewOnHold to pre-existing
-- deployments. ALTER TABLE ADD appends to the physical row — logically
-- they belong between cNewSalesRepCode and cUsername as in the fresh
-- CREATE above, but every query is named so this is cosmetic.
IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE name = 'bPrevOnHold'
      AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOCustomerAssignmentAudit')
)
BEGIN
    ALTER TABLE [SOAssistant].dbo._tb_SOCustomerAssignmentAudit
        ADD bPrevOnHold BIT NULL, bNewOnHold BIT NULL;
END;
GO

-- Idempotent migration: the customer card's Dist Centre before/after,
-- for the "fix this customer's DC" action on the order screens'
-- warehouse-mismatch banner (2026-11-12). NULL on rows that didn't
-- touch it.
IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE name = 'cPrevDistCentre'
      AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOCustomerAssignmentAudit')
)
BEGIN
    ALTER TABLE [SOAssistant].dbo._tb_SOCustomerAssignmentAudit
        ADD cPrevDistCentre VARCHAR(100) NULL, cNewDistCentre VARCHAR(100) NULL;
END;
GO

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = 'IX_SOCustomerAssignmentAudit_Customer'
      AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOCustomerAssignmentAudit')
)
BEGIN
    CREATE INDEX IX_SOCustomerAssignmentAudit_Customer
        ON [SOAssistant].dbo._tb_SOCustomerAssignmentAudit (cCustomerAccount, dtActionAt DESC);
END;
GO

-- -----------------------------------------------------------------------------
-- _tb_SOTargets  (litre-based performance targets — Phase 4 of Analytics).
-- Any combination of the five scope columns is valid: a target "about"
-- the agent (cUsername) alone, a route alone, or any compound ("Yoghurt
-- litres for CustomerX on RouteY by AgentZ" = four columns set). The
-- CHECK constraint only enforces "at least one scope dim set".
--
-- Column sizes match the Evolution tables they mirror so matching joins
-- never truncate: cUsername↔_rtblAgents.cAgentName (50),
-- cRoute↔Client.ulARRoute (100), cCustomerAccount↔Client.Account (20),
-- cCategory↔StkItem.ulIIMainCategory (100), cStockCode↔StkItem.cSimpleCode (20).
--
-- cPeriod values:
--   DAILY   → measure today's litres
--   WEEKLY  → current ISO week, Mon-Sun (matches PerformanceStrip)
--   MONTHLY → calendar month to date
--   CUSTOM  → fixed window: dEffectiveFrom..dEffectiveTo are the
--             measurement bounds (one-shot, non-rolling). Think promos.
--
-- For DAILY/WEEKLY/MONTHLY, dEffectiveFrom/dEffectiveTo are on/off
-- validity dates (dEffectiveTo NULL = still active).
-- -----------------------------------------------------------------------------
IF OBJECT_ID('[SOAssistant].dbo._tb_SOTargets', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOTargets (
        idTarget          INT IDENTITY(1,1) NOT NULL,
        -- Agent id (_rtblAgents.idAgents). Preferred over cUsername
        -- for the "Placed by" dim — the id is stable while the text
        -- name can drift (case, trailing letter, re-spellings). Both
        -- are populated on save: iAgentID drives measurement, cUsername
        -- is the human-readable display.
        iAgentID          INT            NULL,
        cUsername         VARCHAR(50)    NULL,
        -- Telesales rep (Client.ulARTelesalesRep). A telesales target
        -- measures litres on orders delivered to customers assigned to
        -- that telesales rep — different from an agent target, which
        -- measures orders this login placed via the app.
        cTelesales        VARCHAR(100)   NULL,
        -- Sales rep (Client.RepID → SalesRep.Code). Same shape as
        -- cTelesales: filters by the salesrep assigned to the customer
        -- on the order, not by who logged in.
        cSalesRep         VARCHAR(50)    NULL,
        cRoute            VARCHAR(100)   NULL,
        cCustomerAccount  VARCHAR(20)    NULL,
        cCategory         VARCHAR(100)   NULL,
        cStockCode        VARCHAR(20)    NULL,
        cPeriod           VARCHAR(16)    NOT NULL,
        fTargetLitres     DECIMAL(18, 2) NOT NULL,
        dEffectiveFrom    DATE           NOT NULL,
        dEffectiveTo      DATE           NULL,
        cCreatedBy        VARCHAR(50)    NOT NULL,
        dtCreatedAt       DATETIME2(7)   NOT NULL
            CONSTRAINT DF_SOTargets_dt DEFAULT (sysdatetime()),
        CONSTRAINT PK_SOTargets PRIMARY KEY CLUSTERED (idTarget),
        CONSTRAINT CK_SOTargets_Period CHECK
            (cPeriod IN ('DAILY', 'WEEKLY', 'MONTHLY', 'CUSTOM')),
        CONSTRAINT CK_SOTargets_HasScope CHECK (
            iAgentID IS NOT NULL
            OR cUsername IS NOT NULL
            OR cTelesales IS NOT NULL
            OR cSalesRep IS NOT NULL
            OR cRoute IS NOT NULL
            OR cCustomerAccount IS NOT NULL
            OR cCategory IS NOT NULL
            OR cStockCode IS NOT NULL
        ),
        CONSTRAINT CK_SOTargets_CustomRange CHECK (
            cPeriod <> 'CUSTOM' OR dEffectiveTo IS NOT NULL
        ),
        CONSTRAINT CK_SOTargets_TargetPositive CHECK (fTargetLitres > 0)
    );
END;
GO

-- Idempotent migration: adds cTelesales to pre-existing deployments.
-- ALTER TABLE ADD appends to the physical row — logically it belongs
-- next to cUsername as in the fresh CREATE above, but every query is
-- named so this is cosmetic.
IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE name = 'cTelesales'
      AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOTargets')
)
BEGIN
    ALTER TABLE [SOAssistant].dbo._tb_SOTargets
        ADD cTelesales VARCHAR(100) NULL;
END;
GO

-- Idempotent migration: adds cSalesRep to pre-existing deployments.
-- Same shape as the cTelesales migration above.
IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE name = 'cSalesRep'
      AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOTargets')
)
BEGIN
    ALTER TABLE [SOAssistant].dbo._tb_SOTargets
        ADD cSalesRep VARCHAR(50) NULL;
END;
GO

-- Idempotent migration: adds iAgentID to pre-existing deployments.
-- Preferred over cUsername for "Placed by" measurement — a stable int
-- key doesn't drift when the Evolution agent record is renamed and
-- doesn't false-mismatch on case ("BrendaS" vs "Brendas"). On save
-- both columns are populated; measurement prefers iAgentID.
IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE name = 'iAgentID'
      AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOTargets')
)
BEGIN
    ALTER TABLE [SOAssistant].dbo._tb_SOTargets
        ADD iAgentID INT NULL;
END;
GO

-- Rebuild CK_SOTargets_HasScope so it includes cTelesales, cSalesRep
-- and iAgentID. The original constraint was defined before those
-- columns existed, so on pre-existing deployments it rejects targets
-- scoped only to those dims (every known-to-it scope column is NULL).
-- Drop + recreate behind an idempotent guard: act only if the current
-- constraint definition is missing ANY of the three, so re-running is
-- a no-op once rebuilt. OBJECT_DEFINITION returns the SQL text of the
-- constraint, which we grep for the column names.
IF EXISTS (
    SELECT 1 FROM sys.check_constraints
    WHERE name = 'CK_SOTargets_HasScope'
      AND parent_object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOTargets')
      AND (OBJECT_DEFINITION(object_id) NOT LIKE '%cTelesales%'
           OR OBJECT_DEFINITION(object_id) NOT LIKE '%cSalesRep%'
           OR OBJECT_DEFINITION(object_id) NOT LIKE '%iAgentID%')
)
BEGIN
    ALTER TABLE [SOAssistant].dbo._tb_SOTargets
        DROP CONSTRAINT CK_SOTargets_HasScope;
    ALTER TABLE [SOAssistant].dbo._tb_SOTargets
        ADD CONSTRAINT CK_SOTargets_HasScope CHECK (
            iAgentID IS NOT NULL
            OR cUsername IS NOT NULL
            OR cTelesales IS NOT NULL
            OR cSalesRep IS NOT NULL
            OR cRoute IS NOT NULL
            OR cCustomerAccount IS NOT NULL
            OR cCategory IS NOT NULL
            OR cStockCode IS NOT NULL
        );
END;
GO

-- Supporting index for the Order Assistant's per-agent lookup (most
-- recently created active target for this user). Drop + recreate if an
-- older version of this index exists that doesn't INCLUDE cSalesRep —
-- the key lookups add up on this hot path.
IF EXISTS (
    SELECT 1 FROM sys.indexes ix
    WHERE ix.name = 'IX_SOTargets_Username'
      AND ix.object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOTargets')
      AND NOT EXISTS (
          SELECT 1
          FROM sys.index_columns ixc
          JOIN sys.columns col
            ON col.object_id = ixc.object_id
           AND col.column_id = ixc.column_id
          WHERE ixc.object_id = ix.object_id
            AND ixc.index_id  = ix.index_id
            AND ixc.is_included_column = 1
            AND col.name = 'cSalesRep'
      )
)
BEGIN
    DROP INDEX IX_SOTargets_Username ON [SOAssistant].dbo._tb_SOTargets;
END;
GO

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = 'IX_SOTargets_Username'
      AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOTargets')
)
BEGIN
    CREATE INDEX IX_SOTargets_Username
        ON [SOAssistant].dbo._tb_SOTargets (cUsername, dtCreatedAt DESC)
        INCLUDE (cTelesales, cSalesRep, cRoute, cCustomerAccount, cCategory, cStockCode,
                 cPeriod, fTargetLitres, dEffectiveFrom, dEffectiveTo);
END;
GO

-- Supporting index for the Deliveries report Reason column, which asks
-- for the latest outcome per customer across a delivery-date range.
IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = 'IX_SOCustomerContactLog_DeliveryDate'
      AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOCustomerContactLog')
)
BEGIN
    CREATE INDEX IX_SOCustomerContactLog_DeliveryDate
        ON [SOAssistant].dbo._tb_SOCustomerContactLog (dDeliveryDate, cCustomerAccount)
        INCLUDE (cOutcome, dtCreatedAt);
END;
GO

-- -----------------------------------------------------------------------------
-- _tb_SOAppUsers  (user-rights whitelist). An Evolution agent can only
-- log into the Sales Order Assistant if a matching active row exists
-- here. Role governs what they can do:
--   AGENT       read-only — can view targets they own + non-identity
--               targets (route / customer / category / stock), use
--               Customer Sales History filters but not its maintenance
--               actions. Cannot CRUD targets.
--   SUPERVISOR  full access to everything the app currently offers
--               (CRUD targets, CSH maintenance, bulk edits).
--   ADMIN       SUPERVISOR + the Users & Roles management screen.
--
-- iAgentID is the foreign key into [BA_00_LPD_CON].dbo._rtblAgents.
-- UNIQUE so there's at most one role per Evolution agent. bActive=0
-- shadow-deletes (keeps the row for audit but blocks login).
-- -----------------------------------------------------------------------------
IF OBJECT_ID('[SOAssistant].dbo._tb_SOAppUsers', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOAppUsers (
        idAppUser    INT IDENTITY(1,1) NOT NULL,
        iAgentID     INT          NOT NULL,
        cRole        VARCHAR(16)  NOT NULL,
        bActive      BIT          NOT NULL
            CONSTRAINT DF_SOAppUsers_bActive DEFAULT (1),
        cCreatedBy   VARCHAR(50)  NOT NULL,
        dtCreatedAt  DATETIME2(7) NOT NULL
            CONSTRAINT DF_SOAppUsers_dt DEFAULT (sysdatetime()),
        CONSTRAINT PK_SOAppUsers PRIMARY KEY CLUSTERED (idAppUser),
        CONSTRAINT UX_SOAppUsers_Agent UNIQUE (iAgentID),
        CONSTRAINT CK_SOAppUsers_Role CHECK
            (cRole IN ('AGENT', 'SUPERVISOR', 'ADMIN'))
    );
END;
GO

-- The user's warehouse (one of the DCs, WhseLink 48 / 49), kept HERE
-- (2026-11-17). The app used to write it to Evolution's agent record
-- (_rtblAgents.iDefWhseId); it no longer changes anyone's Evolution
-- settings. Copied once from Evolution for existing users, then set on
-- Users & Roles (admins / supervisors) or by a user who may switch their own.
IF COL_LENGTH('[SOAssistant].dbo._tb_SOAppUsers', 'iDefWhseID') IS NULL
    ALTER TABLE [SOAssistant].dbo._tb_SOAppUsers ADD iDefWhseID INT NULL;
GO
-- One-time copy (only users without one yet; reads Evolution, never writes).
UPDATE U
SET iDefWhseID = G.iDefWhseId
FROM [SOAssistant].dbo._tb_SOAppUsers U
JOIN [BA_00_LPD_CON].dbo._rtblAgents G ON G.idAgents = U.iAgentID
WHERE U.iDefWhseID IS NULL
  AND G.iDefWhseId IN (48, 49);
GO

-- -----------------------------------------------------------------------------
-- Access rights (2026-11-17). What each user may see and do, by named RIGHT
-- (backend auth.RIGHTS, frontend utils/permissions.ts). ADMIN always has
-- every right. AGENT / SUPERVISOR: the role's defaults (built into the app,
-- changed by an admin in _tb_SORoleRight), then the user's own changes
-- (_tb_SOAppUserRight) on top. bAllow 1 = has it, 0 = taken away.
-- -----------------------------------------------------------------------------
IF OBJECT_ID('[SOAssistant].dbo._tb_SORoleRight', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SORoleRight (
        cRole        VARCHAR(16)  NOT NULL,
        cRight       VARCHAR(40)  NOT NULL,
        bAllow       BIT          NOT NULL,
        cBy          VARCHAR(50)  NOT NULL,
        dtAt         DATETIME2(0) NOT NULL
                     CONSTRAINT DF__tb_SORoleRight_At DEFAULT (SYSDATETIME()),
        CONSTRAINT PK__tb_SORoleRight PRIMARY KEY CLUSTERED (cRole, cRight),
        CONSTRAINT CK__tb_SORoleRight_Role CHECK (cRole IN ('AGENT', 'SUPERVISOR'))
    );
END;
GO

IF OBJECT_ID('[SOAssistant].dbo._tb_SOAppUserRight', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOAppUserRight (
        idAppUser    INT          NOT NULL,   -- _tb_SOAppUsers.idAppUser
        cRight       VARCHAR(40)  NOT NULL,
        bAllow       BIT          NOT NULL,
        cBy          VARCHAR(50)  NOT NULL,
        dtAt         DATETIME2(0) NOT NULL
                     CONSTRAINT DF__tb_SOAppUserRight_At DEFAULT (SYSDATETIME()),
        CONSTRAINT PK__tb_SOAppUserRight PRIMARY KEY CLUSTERED (idAppUser, cRight)
    );
END;
GO

-- -----------------------------------------------------------------------------
-- _tb_SOCustomerItemMap  (Order Import: customer's item code -> our stock
-- code). Written when a user manually resolves a line on an imported
-- purchase order that didn't match our stock automatically, so the same
-- line matches by itself on the next import.
--
-- cScope: whose codes these are. 'GROUP:<Client.ulARCorpGroup>' (e.g.
-- 'GROUP:Boxer') so one mapping serves every store in the chain, or
-- 'ACCOUNT:<Client.Account>' for customers without a corporate group.
-- cCustCode / cCustItemCode: the line's "Supplier Code" and "Item"
-- (article / barcode) columns as printed on the order; '' when blank.
-- cCustomerAccount: the customer (Client.Account) the mapping was captured
-- for — recorded for traceability; the mapping applies to the whole scope.
-- Lookup order: both codes match > supplier code > item code.
-- Upserted on (cScope, cCustCode, cCustItemCode).
-- -----------------------------------------------------------------------------
IF OBJECT_ID('[SOAssistant].dbo._tb_SOCustomerItemMap', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOCustomerItemMap (
        idItemMap         INT IDENTITY(1,1) NOT NULL,
        cCustomerAccount  VARCHAR(20)    NULL,
        cScope            VARCHAR(120)   NOT NULL,
        cCustCode         VARCHAR(40)    NOT NULL,
        cCustItemCode     VARCHAR(40)    NOT NULL,
        cCustDescription  NVARCHAR(200)  NULL,
        cStockCode        VARCHAR(20)    NOT NULL,
        cCreatedBy        VARCHAR(50)    NOT NULL,
        dtCreatedAt       DATETIME2(7)   NOT NULL
            CONSTRAINT DF_SOCustomerItemMap_dt DEFAULT (sysdatetime()),
        cUpdatedBy        VARCHAR(50)    NULL,
        dtUpdatedAt       DATETIME2(7)   NULL,
        CONSTRAINT PK_SOCustomerItemMap PRIMARY KEY CLUSTERED (idItemMap),
        CONSTRAINT UX_SOCustomerItemMap_Key UNIQUE (cScope, cCustCode, cCustItemCode),
        CONSTRAINT CK_SOCustomerItemMap_HasCode CHECK (cCustCode <> '' OR cCustItemCode <> '')
    );
END;
GO

-- Idempotent migration: adds cCustomerAccount if the table was created
-- before the column existed.
IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE name = 'cCustomerAccount'
      AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOCustomerItemMap')
)
BEGIN
    ALTER TABLE [SOAssistant].dbo._tb_SOCustomerItemMap
        ADD cCustomerAccount VARCHAR(20) NULL;
END;
GO

-- -----------------------------------------------------------------------------
-- _tb_SOImportPackFix  (Order Import: the retailer's pack size is set up
-- wrong for one of its items). A supervisor's correction, remembered per
-- corporate group (cScope, as for item mappings) + the customer's item
-- (cCustCode / cCustItemCode as printed) + the pack the PO PRINTS
-- (fDocPack). Applies only while their PO keeps printing that same pack:
-- once the retailer fixes its setup, the row stops matching by itself.
-- fPack: the pack to use instead; fPack = fDocPack means "both are right"
-- (their case and our crate simply differ, accepted by a supervisor).
-- -----------------------------------------------------------------------------
IF OBJECT_ID('[SOAssistant].dbo._tb_SOImportPackFix', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOImportPackFix (
        idPackFix         INT IDENTITY(1,1) NOT NULL,
        cScope            VARCHAR(120)   NOT NULL,
        cCustCode         VARCHAR(40)    NOT NULL,
        cCustItemCode     VARCHAR(40)    NOT NULL,
        fDocPack          DECIMAL(9,2)   NOT NULL,
        fPack             DECIMAL(9,2)   NOT NULL,
        cCustDescription  NVARCHAR(200)  NULL,
        cStockCode        VARCHAR(20)    NULL,
        cCustomerAccount  VARCHAR(20)    NULL,
        cCreatedBy        VARCHAR(50)    NOT NULL,
        dtCreatedAt       DATETIME2(7)   NOT NULL
            CONSTRAINT DF_SOImportPackFix_dt DEFAULT (sysdatetime()),
        cUpdatedBy        VARCHAR(50)    NULL,
        dtUpdatedAt       DATETIME2(7)   NULL,
        CONSTRAINT PK_SOImportPackFix PRIMARY KEY CLUSTERED (idPackFix),
        CONSTRAINT UX_SOImportPackFix_Key UNIQUE (cScope, cCustCode, cCustItemCode, fDocPack),
        CONSTRAINT CK_SOImportPackFix_Pack CHECK (fDocPack > 0 AND fPack > 0)
    );
END;
GO

-- -----------------------------------------------------------------------------
-- _tb_SOPackSizeAudit  (every change the app makes to OUR pack size,
-- StkItem.ulIIPerCrate in Evolution, from the Order Import screen).
-- Append-only: who, when, old -> new, and the PO that prompted it.
-- -----------------------------------------------------------------------------
IF OBJECT_ID('[SOAssistant].dbo._tb_SOPackSizeAudit', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOPackSizeAudit (
        idPackAudit       INT IDENTITY(1,1) NOT NULL,
        cStockCode        VARCHAR(20)    NOT NULL,
        cOldPack          VARCHAR(50)    NULL,
        cNewPack          VARCHAR(50)    NOT NULL,
        cChangedBy        VARCHAR(50)    NOT NULL,
        dtChangedAt       DATETIME2(7)   NOT NULL
            CONSTRAINT DF_SOPackSizeAudit_dt DEFAULT (sysdatetime()),
        cCustomerAccount  VARCHAR(20)    NULL,
        cPoNumber         VARCHAR(50)    NULL,
        cNote             NVARCHAR(400)  NULL,
        CONSTRAINT PK_SOPackSizeAudit PRIMARY KEY CLUSTERED (idPackAudit)
    );
    CREATE INDEX IX_SOPackSizeAudit_Stock
        ON [SOAssistant].dbo._tb_SOPackSizeAudit (cStockCode, dtChangedAt DESC);
END;
GO

-- -----------------------------------------------------------------------------
-- _tb_SOImportPriceDecision  (Order Import: which price was charged on a
-- purchase-order line whose PO price differs from our Evolution price).
--
-- One row per differing line on every imported order that was CREATED.
-- cChoice: 'EVOLUTION' (charged our price; bAuto = 1 when automatic — the
-- PO was at most 5c above ours), 'PO' (a supervisor charged the PO price)
-- or 'OVERRIDE' (a supervisor typed the price). Read by
-- sql/diagnostics/broken_price_list_rows.sql (section "PO prices that
-- disagree with our price list"); written on button clicks only.
-- -----------------------------------------------------------------------------
IF OBJECT_ID('[SOAssistant].dbo._tb_SOImportPriceDecision', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOImportPriceDecision (
        idPriceDecision   INT IDENTITY(1,1) NOT NULL,
        dtCreatedAt       DATETIME2(7)   NOT NULL
            CONSTRAINT DF_SOImportPriceDecision_dt DEFAULT (sysdatetime()),
        cUsername         VARCHAR(50)    NOT NULL,
        cCustomerAccount  VARCHAR(20)    NOT NULL,
        cScope            VARCHAR(120)   NOT NULL,   -- GROUP:<corp group> / ACCOUNT:<acc>
        cPONumber         VARCHAR(50)    NOT NULL,
        cOrderNum         VARCHAR(50)    NOT NULL,   -- our sales order number
        cStockCode        VARCHAR(20)    NOT NULL,
        cWhseCode         VARCHAR(20)    NULL,
        cPriceSource      VARCHAR(20)    NULL,       -- Price List / Customer Deal / Group Deal
        fQty              FLOAT          NOT NULL,
        fEvoExcl          FLOAT          NOT NULL,
        fEvoIncl          FLOAT          NOT NULL,   -- what our price would charge
        fPOIncl           FLOAT          NOT NULL,
        fChargedIncl      FLOAT          NOT NULL,
        cChoice           VARCHAR(10)    NOT NULL,
        bAuto             BIT            NOT NULL,
        CONSTRAINT PK_SOImportPriceDecision PRIMARY KEY CLUSTERED (idPriceDecision),
        CONSTRAINT CK_SOImportPriceDecision_Choice
            CHECK (cChoice IN ('PO', 'EVOLUTION', 'OVERRIDE', 'REMOVED'))
    );
    CREATE INDEX IX_SOImportPriceDecision_Item
        ON [SOAssistant].dbo._tb_SOImportPriceDecision (cScope, cStockCode, dtCreatedAt);
END;
GO

-- Rebuild the choice constraint on tables created before 'OVERRIDE' /
-- 'REMOVED' existed. REMOVED (2026-12-10): a supervisor took the line off the
-- order because of its price problem; fChargedIncl = 0.
IF EXISTS (
    SELECT 1 FROM sys.check_constraints
    WHERE name = 'CK_SOImportPriceDecision_Choice'
      AND parent_object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOImportPriceDecision')
      AND OBJECT_DEFINITION(object_id) NOT LIKE '%REMOVED%'
)
BEGIN
    ALTER TABLE [SOAssistant].dbo._tb_SOImportPriceDecision
        DROP CONSTRAINT CK_SOImportPriceDecision_Choice;
    ALTER TABLE [SOAssistant].dbo._tb_SOImportPriceDecision
        ADD CONSTRAINT CK_SOImportPriceDecision_Choice
            CHECK (cChoice IN ('PO', 'EVOLUTION', 'OVERRIDE', 'REMOVED'));
END;
GO

-- Archive (Price Review → PO price differences, 2026-11-10). Opening the
-- tab re-prices the open lines; a line that no longer needs fixing is
-- archived so later loads skip it (still viewable on demand):
--   cArchiveStatus FIXED      ours now matches the PO
--                  TOLERANCE  the PO is up to 5c above ours
--                  DISMISSED  a supervisor chose not to fix it; the reason
--                             is in cArchiveNote (required).
-- fOursAtArchive / cSourceAtArchive: our price + its source at that moment.
IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE name = 'dtArchivedAt'
      AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOImportPriceDecision')
)
BEGIN
    ALTER TABLE [SOAssistant].dbo._tb_SOImportPriceDecision
        ADD dtArchivedAt     DATETIME2(7) NULL,
            cArchiveStatus   VARCHAR(10)  NULL,
            cArchivedBy      VARCHAR(50)  NULL,
            fOursAtArchive   FLOAT        NULL,
            cSourceAtArchive VARCHAR(20)  NULL;
END;
GO

-- Settled lines are split by what they were AT IMPORT (2026-11-10):
-- FIXED = was a problem (supervisor-decided, bAuto = 0) and ours is now
-- equal to or within 5c below the PO; TOLERANCE = was charged ours
-- automatically at import. Re-labels lines archived under the first rule
-- (exact match only). Idempotent.
UPDATE [SOAssistant].dbo._tb_SOImportPriceDecision
SET cArchiveStatus = CASE WHEN bAuto = 1 THEN 'TOLERANCE' ELSE 'FIXED' END
WHERE cArchiveStatus IN ('TOLERANCE', 'FIXED')
  AND cArchiveStatus <> CASE WHEN bAuto = 1 THEN 'TOLERANCE' ELSE 'FIXED' END;
GO

-- cArchiveNote: the reason a supervisor gave for DISMISSING a difference
-- (choosing not to fix it). Required by the app for every dismissal.
IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE name = 'cArchiveNote'
      AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOImportPriceDecision')
)
BEGIN
    ALTER TABLE [SOAssistant].dbo._tb_SOImportPriceDecision
        ADD cArchiveNote NVARCHAR(200) NULL;
END;
GO

-- Lines archived by hand during testing, before a reason was required:
-- re-open them so they are fixed or dismissed properly. Idempotent (every
-- real dismissal has a reason).
UPDATE [SOAssistant].dbo._tb_SOImportPriceDecision
SET dtArchivedAt = NULL, cArchiveStatus = NULL, cArchivedBy = NULL,
    fOursAtArchive = NULL, cSourceAtArchive = NULL
WHERE cArchiveStatus = 'DISMISSED' AND cArchiveNote IS NULL;
GO

-- Open lines (dtArchivedAt NULL) + the per-PO tree.
IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = 'IX_SOImportPriceDecision_PO'
      AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOImportPriceDecision')
)
    CREATE INDEX IX_SOImportPriceDecision_PO
        ON [SOAssistant].dbo._tb_SOImportPriceDecision
           (dtArchivedAt, cCustomerAccount, cPONumber, cOrderNum)
        INCLUDE (cArchiveStatus);
GO

-- "Newer PO" (SUPERSEDED) was removed the same day: a line now leaves
-- "to fix" only when fixed, within 5c, or dismissed with a reason. Re-open
-- any line archived that way and drop its index. Idempotent.
UPDATE [SOAssistant].dbo._tb_SOImportPriceDecision
SET dtArchivedAt = NULL, cArchiveStatus = NULL, cArchivedBy = NULL,
    fOursAtArchive = NULL, cSourceAtArchive = NULL
WHERE cArchiveStatus = 'SUPERSEDED';
GO

IF EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = 'IX_SOImportPriceDecision_CustItem'
      AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOImportPriceDecision')
)
    DROP INDEX IX_SOImportPriceDecision_CustItem
        ON [SOAssistant].dbo._tb_SOImportPriceDecision;
GO

-- -----------------------------------------------------------------------------
-- _tb_SOImportDocument  (Order Import: the original purchase-order PDF).
--
-- Stored when the PDF is read, once per distinct file (cSha256 — the same
-- PDF uploaded again reuses its row). cCustomerAccount / cOrderNum are filled
-- in when the import is submitted for review / created. Opened from the
-- import screen and the Price Review screen ("View PO"). Up to 10 MB each;
-- a typical PO is 100-300 KB.
-- -----------------------------------------------------------------------------
IF OBJECT_ID('[SOAssistant].dbo._tb_SOImportDocument', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOImportDocument (
        idDocument        INT IDENTITY(1,1) NOT NULL,
        cCustomerAccount  VARCHAR(20)    NULL,
        cPONumber         VARCHAR(50)    NULL,
        cOrderNum         VARCHAR(50)    NULL,   -- last sales order created from it
        -- The name as uploaded (as emailed). The app opens the PDF as
        -- "<account> - PO <po> - <order>.pdf", built from the columns above
        -- (store.document_display_name), falling back to this.
        cFileName         NVARCHAR(260)  NOT NULL,
        iSizeBytes        INT            NOT NULL,
        cSha256           CHAR(64)       NOT NULL,
        bData             VARBINARY(MAX) NOT NULL,
        cUploadedBy       VARCHAR(50)    NOT NULL,
        dtUploadedAt      DATETIME2(7)   NOT NULL
            CONSTRAINT DF_SOImportDocument_dt DEFAULT (sysdatetime()),
        CONSTRAINT PK_SOImportDocument PRIMARY KEY CLUSTERED (idDocument),
        CONSTRAINT UX_SOImportDocument_Sha UNIQUE (cSha256)
    );
END;
GO

-- Opening a sales order looks up its source document by our order number
-- (sales_orders._load_sales_order -> store.document_for_order).
IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = 'IX_SOImportDocument_Order'
      AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOImportDocument')
)
    CREATE INDEX IX_SOImportDocument_Order
        ON [SOAssistant].dbo._tb_SOImportDocument (cOrderNum);
GO

-- -----------------------------------------------------------------------------
-- Shoprite (Checkers) EDI order download (services/shoprite_edi, 2026-12-09).
--
-- An admin clicks "Fetch Shoprite orders": the raw API response is stored in
-- _tb_SOEdiBatch FIRST, then each order's own JSON goes into
-- _tb_SOImportDocument (like an uploaded PDF, "Source document") and gets an
-- inbox row in _tb_SOEdiOrder. Opening an inbox order runs the normal Order
-- Import checks. Acknowledging (admin only, QA only for now) is a separate
-- click. Every API call and admin action is logged in _tb_SOEdiLog. A login
-- error blocks further calls (_tb_SOEdiState) until an admin clears it.
-- All small tables, read on button clicks / screen open only.
-- -----------------------------------------------------------------------------
IF OBJECT_ID('[SOAssistant].dbo._tb_SOEdiBatch', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOEdiBatch (
        idBatch        INT IDENTITY(1,1) NOT NULL,
        cSource        VARCHAR(20)    NOT NULL,   -- SHOPRITE
        cEnv           VARCHAR(10)    NOT NULL,   -- QA / PROD
        cFetchedBy     VARCHAR(50)    NOT NULL,
        dtFetchedAt    DATETIME2(7)   NOT NULL
            CONSTRAINT DF_SOEdiBatch_dt DEFAULT (sysdatetime()),
        iOrders        INT            NOT NULL,
        cSha256        CHAR(64)       NOT NULL,
        cRawJson       NVARCHAR(MAX)  NOT NULL,   -- the response exactly as received
        CONSTRAINT PK_SOEdiBatch PRIMARY KEY CLUSTERED (idBatch)
    );
END;
GO

-- 2026-12-10: the download is kept forever, but compressed and only once.
-- bRawGzip = the response exactly as received, UTF-8 + gzip (~10x smaller
-- than the NVARCHAR text); iRawBytes its size before; a fetch whose response
-- is byte-for-byte one already stored (same cSha256) keeps no copy and points
-- to it (iSameAsBatchID). cRawJson is only left on rows stored before this;
-- they are compacted by the next fetch (services/shoprite_edi/inbox.py).
IF COL_LENGTH('[SOAssistant].dbo._tb_SOEdiBatch', 'bRawGzip') IS NULL
BEGIN
    ALTER TABLE [SOAssistant].dbo._tb_SOEdiBatch ALTER COLUMN cRawJson NVARCHAR(MAX) NULL;
    ALTER TABLE [SOAssistant].dbo._tb_SOEdiBatch ADD
        bRawGzip        VARBINARY(MAX) NULL,
        iRawBytes       INT            NULL,
        iSameAsBatchID  INT            NULL;
END;
GO
IF NOT EXISTS (SELECT 1 FROM [SOAssistant].sys.indexes WHERE name = 'IX_SOEdiBatch_Sha'
               AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOEdiBatch'))
    CREATE INDEX IX_SOEdiBatch_Sha ON [SOAssistant].dbo._tb_SOEdiBatch (cEnv, cSha256);
GO

IF OBJECT_ID('[SOAssistant].dbo._tb_SOEdiOrder', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOEdiOrder (
        idEdiOrder        INT IDENTITY(1,1) NOT NULL,
        cSource           VARCHAR(20)    NOT NULL,
        cEnv              VARCHAR(10)    NOT NULL,
        cOrderNumber      VARCHAR(30)    NOT NULL,   -- Shoprite's order number (= ExtOrderNum)
        cOrderHeaderId    VARCHAR(30)    NULL,
        cDepot            VARCHAR(20)    NULL,       -- 9515875 DIRECT / 9515876 DC
        cOrderType        VARCHAR(30)    NULL,
        cStoreCode        VARCHAR(20)    NULL,
        cStoreName        NVARCHAR(100)  NULL,
        dOrderDate        DATE           NULL,
        dDeliveryDate     DATE           NULL,
        iLines            INT            NOT NULL,
        fTotalIncl        FLOAT          NULL,
        iDocumentID       INT            NOT NULL,   -- _tb_SOImportDocument (latest copy)
        -- Our generated PO PDF of that JSON (_tb_SOImportDocument), opened as
        -- the "Source document". NULL until made (orders fetched before
        -- 2026-12-10 get it the first time they're opened).
        iPdfDocumentID    INT            NULL,
        iBatchID          INT            NOT NULL,   -- _tb_SOEdiBatch it first came in
        dtFirstSeen       DATETIME2(7)   NOT NULL
            CONSTRAINT DF_SOEdiOrder_first DEFAULT (sysdatetime()),
        dtLastSeen        DATETIME2(7)   NOT NULL
            CONSTRAINT DF_SOEdiOrder_last DEFAULT (sysdatetime()),
        iTimesSeen        INT            NOT NULL
            CONSTRAINT DF_SOEdiOrder_seen DEFAULT (1),
        -- A later download of the same order number had different content.
        bChanged          BIT            NOT NULL
            CONSTRAINT DF_SOEdiOrder_changed DEFAULT (0),
        cStatus           VARCHAR(12)    NOT NULL
            CONSTRAINT DF_SOEdiOrder_status DEFAULT ('NEW'),   -- NEW / DISMISSED
        cStatusBy         VARCHAR(50)    NULL,
        dtStatusAt        DATETIME2(7)   NULL,
        cStatusNote       NVARCHAR(400)  NULL,
        dtAcknowledgedAt  DATETIME2(7)   NULL,
        cAcknowledgedBy   VARCHAR(50)    NULL,
        cAckResponse      NVARCHAR(400)  NULL,
        CONSTRAINT PK_SOEdiOrder PRIMARY KEY CLUSTERED (idEdiOrder),
        CONSTRAINT UX_SOEdiOrder_Number UNIQUE (cSource, cEnv, cOrderNumber),
        CONSTRAINT CK_SOEdiOrder_Status CHECK (cStatus IN ('NEW', 'DISMISSED'))
    );
END;
GO

-- Idempotent migration (2026-12-10): the generated PO PDF next to the JSON.
IF COL_LENGTH('[SOAssistant].dbo._tb_SOEdiOrder', 'iPdfDocumentID') IS NULL
    ALTER TABLE [SOAssistant].dbo._tb_SOEdiOrder ADD iPdfDocumentID INT NULL;
GO

-- Idempotent migration (2026-12-10): the stored result of checking the order
-- (the Order Import checks, run at fetch and on "Re-check"), so the inbox
-- shows each open order's problem lines without opening it.
--   cCheckAccount  the customer it was checked for (picked by store code, or
--                  chosen by a user); cCheckWhse the warehouse (customer's DC)
--   cCheckJson     summary: order issues + the lines needing attention
--   iProblemLines / bCanCreate / dtCheckedAt  for the list
IF COL_LENGTH('[SOAssistant].dbo._tb_SOEdiOrder', 'cCheckJson') IS NULL
    ALTER TABLE [SOAssistant].dbo._tb_SOEdiOrder ADD
        cCheckAccount  VARCHAR(20)   NULL,
        cCheckWhse     VARCHAR(20)   NULL,
        cCheckJson     NVARCHAR(MAX) NULL,
        iProblemLines  INT           NULL,
        bCanCreate     BIT           NULL,
        dtCheckedAt    DATETIME2(7)  NULL;
GO

-- Find Orders searches by order / delivery date.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_SOEdiOrder_OrderDate'
               AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOEdiOrder'))
    CREATE INDEX IX_SOEdiOrder_OrderDate
        ON [SOAssistant].dbo._tb_SOEdiOrder (cSource, cEnv, dOrderDate);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_SOEdiOrder_DeliveryDate'
               AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOEdiOrder'))
    CREATE INDEX IX_SOEdiOrder_DeliveryDate
        ON [SOAssistant].dbo._tb_SOEdiOrder (cSource, cEnv, dDeliveryDate);
GO

IF OBJECT_ID('[SOAssistant].dbo._tb_SOEdiLog', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOEdiLog (
        idLog          INT IDENTITY(1,1) NOT NULL,
        dtAt           DATETIME2(7)   NOT NULL
            CONSTRAINT DF_SOEdiLog_dt DEFAULT (sysdatetime()),
        cSource        VARCHAR(20)    NOT NULL,
        cEnv           VARCHAR(10)    NOT NULL,
        cUsername      VARCHAR(50)    NOT NULL,
        -- FETCH / ACK / LOGIN_BLOCK / CLEAR_BLOCK / DISMISS / REOPEN
        cAction        VARCHAR(20)    NOT NULL,
        bOk            BIT            NOT NULL,
        iBatchID       INT            NULL,
        cOrderNumbers  NVARCHAR(MAX)  NULL,
        cDetail        NVARCHAR(2000) NULL,       -- never holds the password / token
        CONSTRAINT PK_SOEdiLog PRIMARY KEY CLUSTERED (idLog)
    );
END;
GO

IF OBJECT_ID('[SOAssistant].dbo._tb_SOEdiState', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOEdiState (
        cSource        VARCHAR(20)    NOT NULL,
        cEnv           VARCHAR(10)    NOT NULL,
        -- Set by a login error (HTTP 401/403, Shoprite 301/302/303/308/312):
        -- every call is refused until an admin clears it.
        bLoginBlocked  BIT            NOT NULL
            CONSTRAINT DF_SOEdiState_blocked DEFAULT (0),
        cBlockReason   NVARCHAR(400)  NULL,
        dtBlockedAt    DATETIME2(7)   NULL,
        cClearedBy     VARCHAR(50)    NULL,
        dtClearedAt    DATETIME2(7)   NULL,
        CONSTRAINT PK_SOEdiState PRIMARY KEY CLUSTERED (cSource, cEnv)
    );
END;
GO

-- -----------------------------------------------------------------------------
-- _vw_SOEdiOrderLine  (Shoprite EDI: the downloaded orders' lines as rows).
--
-- Each fetched Shoprite order is stored as its own JSON document in
-- _tb_SOImportDocument (cFileName 'Shoprite <order no>.json', cPONumber =
-- Shoprite's order number = InvNum.ExtOrderNum of the order the current EDI
-- creates). This unpacks it: one row per order line, Shoprite's figures as
-- sent (Packs, per-PACK prices, line totals) plus the derived Units /
-- UnitExcl / UnitIncl the Order Import works with, and our stock code when
-- the article is mapped (_tb_SOCustomerItemMap, GROUP:Checkers).
--
-- Parses JSON on every read: for ad-hoc queries and mapping work, not for
-- screens. Join to Evolution with COLLATE DATABASE_DEFAULT, e.g.
--   ... JOIN dbo.InvNum N ON N.ExtOrderNum = V.OrderNo COLLATE DATABASE_DEFAULT
-- -----------------------------------------------------------------------------
CREATE OR ALTER VIEW dbo._vw_SOEdiOrderLine AS
SELECT  D.idDocument                                             AS DocumentID,
        D.cPONumber                                              AS OrderNo,
        -- Padded to 5 with leading zeros like Client.ucARStoreCode
        -- ("1030" -> "01030", "G717" -> "0G717"; mapping.store_code).
        CASE WHEN LEN(H.StoreCode) BETWEEN 1 AND 4
             THEN RIGHT('00000' + H.StoreCode, 5) ELSE H.StoreCode END AS StoreCode,
        H.StoreName,
        TRY_CAST(LEFT(H.OrderDate, 10) AS DATE)                  AS OrderDate,
        L.LineNumber,
        A.Article,
        B.SupplierCode,
        CASE WHEN LEN(L.Gtin) = 14 AND LEFT(L.Gtin, 1) = '0'
             THEN SUBSTRING(L.Gtin, 2, 13) ELSE L.Gtin END       AS Barcode,
        L.Description,
        L.Packs,
        TRY_CAST(L.SizeTxt AS FLOAT)                             AS CaseSize,
        L.Packs * TRY_CAST(L.SizeTxt AS FLOAT)                   AS Units,
        L.PackExcl,
        L.PackIncl,
        L.LineExcl,
        L.LineIncl,
        ROUND(L.LineExcl / NULLIF(L.Packs * TRY_CAST(L.SizeTxt AS FLOAT), 0), 4) AS UnitExcl,
        ROUND(L.LineIncl / NULLIF(L.Packs * TRY_CAST(L.SizeTxt AS FLOAT), 0), 4) AS UnitIncl,
        TRY_CAST(LEFT(DL.DeliveryDate, 10) AS DATE)              AS DeliveryDate,
        LTRIM(RTRIM(M.cStockCode))                               AS MappedStockCode
FROM    dbo._tb_SOImportDocument D
CROSS APPLY OPENJSON(CAST(D.bData AS VARCHAR(MAX)))
        WITH (
            OrderDate  NVARCHAR(30)  '$.creationDateTimeField',
            BuyerIds   NVARCHAR(MAX) '$.buyerField.additionalPartyIdentificationField' AS JSON
        ) HJ
CROSS APPLY (
        SELECT MAX(CASE WHEN t = 'BUYER_ASSIGNED_IDENTIFIER_FOR_A_PARTY' THEN v END) AS StoreCode,
               MAX(CASE WHEN t = 'BUYER_ASSIGNED_DESCRIPTION_FOR_A_PARTY' THEN v END) AS StoreName,
               HJ.OrderDate AS OrderDate
        FROM OPENJSON(HJ.BuyerIds) WITH (
                t NVARCHAR(60)  '$.additionalPartyIdentificationTypeCodeField',
                v NVARCHAR(100) '$.valueField')
        ) H
CROSS APPLY OPENJSON(CAST(D.bData AS VARCHAR(MAX)), '$.orderLineItemField')
        WITH (
            LineNumber  INT           '$.lineItemNumberField',
            Packs       FLOAT         '$.requestedQuantityField.valueField',
            PackExcl    FLOAT         '$.monetaryAmountExcludingTaxesField.valueField',
            PackIncl    FLOAT         '$.monetaryAmountIncludingTaxesField.valueField',
            LineExcl    FLOAT         '$.netAmountField.valueField',
            LineIncl    FLOAT         '$.netPriceField.valueField',
            Gtin        VARCHAR(20)   '$.transactionalTradeItemField.gtinField',
            Description NVARCHAR(200) '$.transactionalTradeItemField.tradeItemDescriptionField.valueField',
            SizeTxt     NVARCHAR(20)  '$.transactionalTradeItemField.sizeField[0].descriptiveSizeField.valueField',
            ItemIds     NVARCHAR(MAX) '$.transactionalTradeItemField.additionalTradeItemIdentificationField' AS JSON,
            Details     NVARCHAR(MAX) '$.orderLineItemDetailField' AS JSON
        ) L
OUTER APPLY (
        SELECT TOP 1 v AS Article
        FROM OPENJSON(L.ItemIds) WITH (
                t NVARCHAR(60) '$.additionalTradeItemIdentificationTypeCodeField',
                v NVARCHAR(40) '$.valueField')
        WHERE t = 'BUYER_ASSIGNED_ITEMID'
        ) A
OUTER APPLY (
        SELECT TOP 1 NULLIF(v, '') AS SupplierCode
        FROM OPENJSON(L.ItemIds) WITH (
                t NVARCHAR(60) '$.additionalTradeItemIdentificationTypeCodeField',
                v NVARCHAR(40) '$.valueField')
        WHERE t = 'SUPPLIER_ASSIGNED_ITEMID'
        ) B
OUTER APPLY (
        SELECT TOP 1 DeliveryDate
        FROM OPENJSON(L.Details) WITH (
                DeliveryDate NVARCHAR(30)
                '$.orderLogisticalInformationField.orderLogisticalDateInformationField.requestedDeliveryDateTimeField.dateField')
        ) DL
LEFT JOIN dbo._tb_SOCustomerItemMap M
       ON M.cScope = 'GROUP:Checkers' AND M.cCustCode = '' AND M.cCustItemCode = A.Article
WHERE   D.cFileName LIKE 'Shoprite %.json'
  AND   ISJSON(CAST(D.bData AS VARCHAR(MAX))) = 1;
GO

-- -----------------------------------------------------------------------------
-- _tb_SODraftOrder  (orders saved as a draft, to finish later).
--
-- Saved from the Order Assistant or Sales Order Entry; private to the agent
-- who saved it (cUsername), one per agent per customer. cDraftJson is the
-- screen's state (header + lines); prices are fetched again on reopen.
-- Deleted when the order is placed, by the agent, or automatically 3 days
-- after dtCreatedAt (purged when drafts are listed). From the next day the
-- agent gets a pop-up to finish or delete it.
-- -----------------------------------------------------------------------------
IF OBJECT_ID('[SOAssistant].dbo._tb_SODraftOrder', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SODraftOrder (
        idDraft           INT IDENTITY(1,1) NOT NULL,
        cUsername         VARCHAR(50)    NOT NULL,
        cSource           VARCHAR(20)    NOT NULL,
        cCustomerAccount  VARCHAR(50)    NOT NULL,
        cCustomerName     NVARCHAR(100)  NULL,
        iLines            INT            NOT NULL,
        fTotalIncl        FLOAT          NULL,
        cDraftJson        NVARCHAR(MAX)  NOT NULL,
        dtCreatedAt       DATETIME2(7)   NOT NULL
            CONSTRAINT DF_SODraftOrder_Created DEFAULT (sysdatetime()),
        dtUpdatedAt       DATETIME2(7)   NOT NULL
            CONSTRAINT DF_SODraftOrder_Updated DEFAULT (sysdatetime()),
        CONSTRAINT PK_SODraftOrder PRIMARY KEY CLUSTERED (idDraft),
        CONSTRAINT UQ_SODraftOrder_UserCustomer UNIQUE (cUsername, cCustomerAccount),
        CONSTRAINT CK_SODraftOrder_Source
            CHECK (cSource IN ('ORDER_ASSISTANT', 'SALES_ORDER_ENTRY'))
    );
    CREATE INDEX IX_SODraftOrder_Created
        ON [SOAssistant].dbo._tb_SODraftOrder (dtCreatedAt);
END;
GO

-- -----------------------------------------------------------------------------
-- _vw_SODraftOrderLines  (read-only: the draft orders' lines as a table).
--
-- Drafts store their lines as JSON (cDraftJson, the screen's own state).
-- This view unpacks them for ad-hoc queries; the app doesn't use it.
-- Prices are as they were when the draft was saved: the app fetches them
-- again when a draft is reopened. Needs compatibility level 130+ (OPENJSON).
--   SELECT * FROM [SOAssistant].dbo._vw_SODraftOrderLines
--   WHERE cUsername = '...' ORDER BY idDraft, iLineNo;
-- -----------------------------------------------------------------------------
CREATE OR ALTER VIEW dbo._vw_SODraftOrderLines AS
SELECT
    d.idDraft,
    d.cUsername,
    d.cSource,
    d.cCustomerAccount,
    d.cCustomerName,
    d.dtCreatedAt,
    d.dtUpdatedAt,
    CAST(DATEADD(day, 3, CAST(d.dtCreatedAt AS date)) AS date)     AS dExpiresOn,
    JSON_VALUE(d.cDraftJson, '$.header.externalOrder')              AS cPONumber,
    TRY_CAST(JSON_VALUE(d.cDraftJson, '$.header.deliveryDate') AS date) AS dDeliveryDate,
    CAST(l.[key] AS int) + 1                                        AS iLineNo,
    j.cStockCode,
    j.cItemDescription,
    j.cDescription,
    j.cWarehouse,
    j.fQuantity,
    j.iPackSize,
    j.fPriceExclAtSave,
    j.fPriceInclAtSave,
    j.cPriceSource,
    j.fDiscountPercent,
    j.iTaxTypeId,
    j.bNeedsConfirm
FROM dbo._tb_SODraftOrder AS d
CROSS APPLY OPENJSON(d.cDraftJson, '$.lines') AS l
CROSS APPLY OPENJSON(l.[value]) WITH (
    cStockCode        VARCHAR(20)    '$.stock_code',
    cItemDescription  NVARCHAR(100)  '$.item_description',
    cDescription      NVARCHAR(100)  '$.description',
    cWarehouse        VARCHAR(20)    '$.warehouse_code',
    fQuantity         DECIMAL(18,4)  '$.quantity',
    iPackSize         INT            '$.pack_size',
    fPriceExclAtSave  DECIMAL(18,4)  '$.unit_price',
    fPriceInclAtSave  DECIMAL(18,4)  '$.unit_price_incl',
    cPriceSource      VARCHAR(30)    '$.price_source',
    fDiscountPercent  DECIMAL(9,4)   '$.discount_percent',
    iTaxTypeId        INT            '$.tax_type_id',
    bNeedsConfirm     BIT            '$.needs_confirm'
) AS j;
GO

-- -----------------------------------------------------------------------------
-- _tb_SOImportReview  (Order Import: orders handed to a supervisor).
--
-- An agent submits an import whose only problem is a PO price too far from
-- ours (PO more than 5c above, or ours above the PO). A supervisor opens it
-- on the Price Review screen, sets the prices and creates the order
-- (cStatus CREATED, cOrderNum) or rejects it with a reason (REJECTED).
-- cDocumentJson: the lines read from the PDF (ParsedOrder), so the import
-- is re-checked against Evolution as it is when the supervisor opens it.
-- -----------------------------------------------------------------------------
IF OBJECT_ID('[SOAssistant].dbo._tb_SOImportReview', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOImportReview (
        idReview          INT IDENTITY(1,1) NOT NULL,
        cStatus           VARCHAR(10)    NOT NULL,
        cCustomerAccount  VARCHAR(20)    NOT NULL,
        cCustomerName     NVARCHAR(100)  NULL,
        cPONumber         VARCHAR(50)    NOT NULL,
        iDocumentID       INT            NULL,       -- _tb_SOImportDocument
        dOrderDate        DATE           NULL,
        dDeliveryDate     DATE           NULL,
        cDescription      NVARCHAR(40)   NULL,
        cDocumentJson     NVARCHAR(MAX)  NOT NULL,
        fPOTotalIncl      FLOAT          NULL,
        iReviewLines      INT            NOT NULL,   -- lines needing a price decision
        cSubmittedBy      VARCHAR(50)    NOT NULL,
        dtSubmittedAt     DATETIME2(7)   NOT NULL
            CONSTRAINT DF_SOImportReview_dt DEFAULT (sysdatetime()),
        cSubmitNote       NVARCHAR(500)  NULL,
        cReviewedBy       VARCHAR(50)    NULL,
        dtReviewedAt      DATETIME2(7)   NULL,
        cReviewNote       NVARCHAR(500)  NULL,
        cOrderNum         VARCHAR(50)    NULL,
        CONSTRAINT PK_SOImportReview PRIMARY KEY CLUSTERED (idReview),
        CONSTRAINT CK_SOImportReview_Status
            CHECK (cStatus IN ('PENDING', 'CREATED', 'REJECTED'))
    );
    CREATE INDEX IX_SOImportReview_Status
        ON [SOAssistant].dbo._tb_SOImportReview (cStatus, dtSubmittedAt);
    CREATE INDEX IX_SOImportReview_PO
        ON [SOAssistant].dbo._tb_SOImportReview (cCustomerAccount, cPONumber, cStatus);
END;
GO

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = 'IX_SOImportReview_Order'
      AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOImportReview')
)
    CREATE INDEX IX_SOImportReview_Order
        ON [SOAssistant].dbo._tb_SOImportReview (cOrderNum)
        INCLUDE (iDocumentID);
GO

-- Supporting index for _fn_SOOrderIntake: one CREATE row per order,
-- looked up by InvNum.AutoIndex.
IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = 'IX_SOOrderAssistantAudit_InvNumAction'
      AND object_id = OBJECT_ID('[SOAssistant].dbo._tb_SOOrderAssistantAudit')
)
BEGIN
    CREATE INDEX IX_SOOrderAssistantAudit_InvNumAction
        ON [SOAssistant].dbo._tb_SOOrderAssistantAudit (iInvNumAutoIndex, cAction)
        INCLUDE (cUsername, cSourceApp, dtActionAt, iAgentID);
END;
GO

-- =============================================================================
-- _fn_SOOrderIntake(@from date, @to date, @cats)  — Order Intake dashboard source.
--
-- @cats (2026-12-12): NULL = every line; '|Milk|Juice|' = only lines whose
-- item group (category) is listed, so an order counts when it has a line
-- in one of them and its figures are those lines only.
--
-- One row per sales order CREATED (InvNum_dCreatedDate) in [@from, @to],
-- with ordered + invoiced qty / litres / excl amount and who placed it.
-- Lives down here (not with the other functions) because it reads
-- _tb_SOOrderAssistantAudit, which must exist first.
--
-- Which orders: originals in DocState 1 (unprocessed) or 4 (archived).
-- When Evolution partially processes an order it archives the original
-- (DocState 4) and creates a COPY carrying the same lines (DocState 3,
-- OrigDocID = original AutoIndex), stamped with the processing time. The
-- archived original already holds what was ordered AND what was invoiced,
-- so DocState 3 is left out entirely (verified 2026-11-09: no DocState-3
-- order exists that isn't such a copy). Counting the copy would double
-- every split order and invent a second "order" at processing time.
--
-- Metrics, per line then summed:
--   Ordered  = fQuantity              / fQuantityLineTotExcl
--   Invoiced = fQtyProcessed          / fQtyProcessedLineTotExcl
--   Lost     = ordered - invoiced, ARCHIVED (DocState 4) orders only —
--              an unprocessed order isn't lost, it just isn't invoiced yet.
--   So: Ordered = Invoiced + Lost + still open (unprocessed).
--   Litres = qty x StkItem.ulIISize. Cancelled orders are not included.
--
-- DC lines only: a line counts only when its warehouse is one of the two
-- distribution centres (incl. their damaged-goods warehouses):
--   48 01.HOF_POL + 62 DG_01.HOF_POL -> 'Polokwane'
--   49 01.HOF_MAK + 61 DG_01.HOF_MAK -> 'Makhado'
-- (the @dcs list below — add a new DC there). Lines on any other
-- warehouse (01.HOF_MAN1 bulk / factory, 01.HOF, FFACT, FBULK, ...) are
-- ignored, and an order with no DC line at all drops out of the report.
-- DistCentre = the DC carrying most of the order's ordered excl amount, so
-- an order is still one row (orders with lines on both DCs are rare: 10
-- from Aug–Nov 2026; their smaller DC's lines count under the bigger one).
--
-- OrderSource: 'SO Assistant' when the app wrote a CREATE audit row for the
-- order, else 'Evolution'. AppScreen keeps the finer split
-- (ORDER_ASSISTANT / SALES_ORDER_ENTRY) for later use.
-- AgentID / UserName: resolved by Evolution agent ID, and the name is always
-- read from _rtblAgents.cAgentName — one place, so 'Brendas' / 'BrendaS'
-- collapse into one person and a rename in Evolution shows the new name on
-- old orders too. App orders: the audit row's iAgentID (falls back to a
-- case-insensitive name match if it was never resolved). Evolution orders:
-- InvNum_iCreatedAgentID, else iINVNUMAgentID (Evolution stamps the person
-- on iINVNUMAgentID and often leaves the created agent NULL: confirmed on
-- prod 2026-12-09). No agent found -> the audit username, else 'SDK' (an
-- order created by an automatic process, e.g. EDI, with no agent on it).
--
-- CorpGroup / Route: from the customer card (Client ulARCorpGroup /
-- ulARRoute) as it is NOW; blanks become 'Non Corporate' / 'No route'.
--
-- Shape: MULTI-STATEMENT on purpose (2026-11-08 measurement). The inline
-- version used a per-order OUTER APPLY over _btblInvoiceLines; SQL Server
-- spooled every invoice line ever and re-read the spool once per order
-- (56M worktable reads, ~64 s for ONE day). Here the day's orders land in
-- @orders first, then their lines are summed in ONE set-based join, so
-- invoice lines cost at most a single pass no matter how many orders.
--
-- InvNum itself is still scanned (no index on InvNum_dCreatedDate, and
-- AutoIndex can't bound it: branch ID ranges mean it isn't in date order).
-- An index on InvNum_dCreatedDate would remove that — Evolution table, so
-- agree it with IT / the Evolution partner first (PERFORMANCE.md).
--
-- Time zone: Evolution stamps InvNum_dCreatedDate in UTC, while our audit
-- dtActionAt is SQL Server local time (SAST). Verified 2026-11-08: an
-- app order's created date was exactly 2 h before its audit row. All
-- dates/hours here are LOCAL: the @from/@to day bounds are shifted to UTC
-- for the InvNum filter, and CreatedAt = audit dtActionAt for app orders
-- (exact capture time) else InvNum_dCreatedDate + the server's UTC offset.
-- App orders whose InvNum_dCreatedDate is NULL (seen on a dev copy where
-- the SDK didn't stamp it) are still picked up via the audit table.
--
-- Keep ranges short (the API caps at 31 days).
-- =============================================================================
-- Inline -> multi-statement can't be done with ALTER; drop first.
DROP FUNCTION IF EXISTS dbo._fn_SOOrderIntake;
GO

CREATE FUNCTION dbo._fn_SOOrderIntake (@from date, @to date, @cats NVARCHAR(400))
RETURNS @out TABLE (
    AutoIndex         INT            NOT NULL PRIMARY KEY,
    OrderNum          VARCHAR(50)    NULL,
    OrderDate         DATETIME       NULL,
    InvDate           DATETIME       NULL,
    DocState          INT            NULL,
    CreatedAt         DATETIME       NULL,
    CreatedDate       DATE           NULL,
    CreatedHour       INT            NULL,
    OrderSource       VARCHAR(20)    NOT NULL,
    AppScreen         VARCHAR(32)    NULL,
    AgentID           INT            NULL,
    UserName          VARCHAR(100)   NOT NULL,
    CorpGroup         VARCHAR(100)   NOT NULL,
    DistCentre        VARCHAR(100)   NOT NULL,
    Route             VARCHAR(100)   NOT NULL,
    CustomerAccount   VARCHAR(50)    NULL,
    CustomerName      VARCHAR(200)   NULL,
    OrderedQty        FLOAT          NOT NULL,
    InvoicedQty       FLOAT          NOT NULL,
    OrderedLitres     FLOAT          NOT NULL,
    InvoicedLitres    FLOAT          NOT NULL,
    OrderedExclAmnt   FLOAT          NOT NULL,
    InvoicedExclAmnt  FLOAT          NOT NULL,
    LostQty           FLOAT          NOT NULL,
    LostLitres        FLOAT          NOT NULL,
    LostExclAmnt      FLOAT          NOT NULL
)
AS
BEGIN
    -- 1. The orders captured in the range (originals only — see header).
    DECLARE @orders TABLE (
        AutoIndex   INT      NOT NULL PRIMARY KEY,
        OrderNum    VARCHAR(50) NULL,
        OrderDate   DATETIME NULL,
        InvDate     DATETIME NULL,
        DocState    INT      NULL,
        CreatedAt   DATETIME NULL,
        AccountID   INT      NULL,
        CreatedAgentID INT   NULL
    );

    -- Local day bounds, and the same bounds in UTC for InvNum. The offset
    -- is read from the server clock (SAST = +120 min, no daylight saving).
    DECLARE @offsetMin INT       = DATEDIFF(MINUTE, SYSUTCDATETIME(), SYSDATETIME());
    DECLARE @fromLocal DATETIME  = CAST(@from AS DATETIME);
    DECLARE @toLocal   DATETIME  = DATEADD(DAY, 1, CAST(@to AS DATETIME));
    DECLARE @fromUtc   DATETIME  = DATEADD(MINUTE, -@offsetMin, @fromLocal);
    DECLARE @toUtc     DATETIME  = DATEADD(MINUTE, -@offsetMin, @toLocal);

    -- 1a. Orders whose (UTC) created date falls in the range.
    INSERT INTO @orders
    SELECT NUM.AutoIndex, NUM.OrderNum, NUM.OrderDate, NUM.InvDate, NUM.DocState,
           DATEADD(MINUTE, @offsetMin, NUM.InvNum_dCreatedDate),
           NUM.AccountID,
           COALESCE(NULLIF(NUM.InvNum_iCreatedAgentID, 0), NULLIF(NUM.iINVNUMAgentID, 0))
    FROM [BA_00_LPD_CON].dbo.InvNum NUM
    WHERE NUM.DocType = 4
      AND NUM.DocState IN (1, 4)   -- unprocessed + archived (see header)
      -- originals only: split-order copies carry OrigDocID = original
      AND (NUM.OrigDocID IS NULL OR NUM.OrigDocID = 0 OR NUM.OrigDocID = NUM.AutoIndex)
      AND NUM.InvNum_dCreatedDate >= @fromUtc
      AND NUM.InvNum_dCreatedDate <  @toUtc;

    -- 1b. App orders captured in the range that 1a missed (NULL created
    -- date). PK seeks on InvNum — the audit table is small.
    INSERT INTO @orders
    SELECT NUM.AutoIndex, NUM.OrderNum, NUM.OrderDate, NUM.InvDate, NUM.DocState,
           NULL, NUM.AccountID,
           COALESCE(NULLIF(NUM.InvNum_iCreatedAgentID, 0), NULLIF(NUM.iINVNUMAgentID, 0))
    FROM [BA_00_LPD_CON].dbo.InvNum NUM
    WHERE NUM.AutoIndex IN (
            SELECT A.iInvNumAutoIndex
            FROM [SOAssistant].dbo._tb_SOOrderAssistantAudit A
            WHERE A.cAction = 'CREATE'
              AND A.dtActionAt >= @fromLocal
              AND A.dtActionAt <  @toLocal)
      AND NUM.InvNum_dCreatedDate IS NULL
      AND NUM.DocType = 4
      AND NUM.DocState IN (1, 4)
      AND (NUM.OrigDocID IS NULL OR NUM.OrigDocID = 0 OR NUM.OrigDocID = NUM.AutoIndex);

    -- 2. Line totals for exactly those orders, DC warehouses only, per
    -- (order, DC), in one set-based pass.
    DECLARE @dcs TABLE (WhseLink INT NOT NULL PRIMARY KEY, DistCentre VARCHAR(100) NOT NULL);
    INSERT INTO @dcs VALUES
        (48, 'Polokwane'), (62, 'Polokwane'),   -- 01.HOF_POL, DG_01.HOF_POL
        (49, 'Makhado'),   (61, 'Makhado');     -- 01.HOF_MAK, DG_01.HOF_MAK

    DECLARE @lines TABLE (
        AutoIndex         INT   NOT NULL,
        DistCentre        VARCHAR(100) NOT NULL,
        OrderedQty        FLOAT NULL,
        InvoicedQty       FLOAT NULL,
        OrderedLitres     FLOAT NULL,
        InvoicedLitres    FLOAT NULL,
        OrderedExclAmnt   FLOAT NULL,
        InvoicedExclAmnt  FLOAT NULL,
        LostQty           FLOAT NULL,
        LostLitres        FLOAT NULL,
        LostExclAmnt      FLOAT NULL,
        PRIMARY KEY (AutoIndex, DistCentre)
    );

    INSERT INTO @lines
    SELECT O.AutoIndex,
           D.DistCentre,
           SUM(LIN.fQuantity),
           SUM(LIN.fQtyProcessed),
           SUM(STK.ulIISize * LIN.fQuantity),
           SUM(STK.ulIISize * LIN.fQtyProcessed),
           SUM(LIN.fQuantityLineTotExcl),
           SUM(LIN.fQtyProcessedLineTotExcl),
           -- Lost: archived orders only. Per line, never below 0 (a line
           -- invoiced above its ordered qty doesn't cancel another's loss).
           SUM(CASE WHEN O.DocState = 4 AND LIN.fQuantity > LIN.fQtyProcessed
                    THEN LIN.fQuantity - LIN.fQtyProcessed ELSE 0 END),
           SUM(CASE WHEN O.DocState = 4 AND LIN.fQuantity > LIN.fQtyProcessed
                    THEN STK.ulIISize * (LIN.fQuantity - LIN.fQtyProcessed) ELSE 0 END),
           SUM(CASE WHEN O.DocState = 4 AND LIN.fQuantityLineTotExcl > LIN.fQtyProcessedLineTotExcl
                    THEN LIN.fQuantityLineTotExcl - LIN.fQtyProcessedLineTotExcl ELSE 0 END)
    FROM @orders O
    JOIN [BA_00_LPD_CON].dbo._btblInvoiceLines LIN ON LIN.iInvoiceID = O.AutoIndex
    JOIN [BA_00_LPD_CON].dbo.StkItem STK           ON STK.StockLink  = LIN.iStockCodeID
    JOIN @dcs D                                     ON D.WhseLink     = LIN.iWarehouseID
    -- Category filter (2026-12-12): @cats = '|Milk|Juice|' keeps only lines
    -- whose item group is listed; NULL = every line. EXISTS (not a join) so
    -- an item with more than one item-level detail row can't double a line.
    WHERE @cats IS NULL OR EXISTS (
        SELECT 1
        FROM [BA_00_LPD_CON].dbo._etblStockDetails DET
        JOIN [BA_00_LPD_CON].dbo.GrpTbl GRP ON GRP.idGrpTbl = DET.GroupID
        WHERE DET.StockID = LIN.iStockCodeID AND DET.WhseID < 1
          AND @cats LIKE N'%|' + (GRP.StGroup COLLATE DATABASE_DEFAULT) + N'|%')
    GROUP BY O.AutoIndex, D.DistCentre;

    -- 3. Who / where, plus the totals.
    INSERT INTO @out
    SELECT
        O.AutoIndex,
        O.OrderNum,
        O.OrderDate,
        O.InvDate,
        O.DocState,
        -- Local capture time: the app's own audit timestamp when we have
        -- it (exact), else Evolution's created date shifted from UTC.
        COALESCE(CAST(AA.dtActionAt AS DATETIME), O.CreatedAt),
        CAST(COALESCE(CAST(AA.dtActionAt AS DATETIME), O.CreatedAt) AS date),
        DATEPART(HOUR, COALESCE(CAST(AA.dtActionAt AS DATETIME), O.CreatedAt)),
        CASE WHEN AA.idSOAppAudit IS NULL THEN 'Evolution' ELSE 'SO Assistant' END,
        AA.cSourceApp,
        X.AgentID,
        -- [SOAssistant] and [BA_00_LPD_CON] have different collations
        -- (Latin1_General_CI_AS vs SQL_Latin1_General_CP1_CI_AS); mixing
        -- them in one COALESCE needs an explicit COLLATE (Msg 457).
        COALESCE(AG.cAgentName COLLATE DATABASE_DEFAULT,
                 AA.cUsername  COLLATE DATABASE_DEFAULT,
                 'SDK'),
        ISNULL(NULLIF(LTRIM(RTRIM(CL.ulARCorpGroup)), ''), 'Non Corporate'),
        -- DC from the order's lines (see header); route from the
        -- customer's CURRENT card.
        DC.DistCentre,
        ISNULL(NULLIF(LTRIM(RTRIM(CL.ulARRoute)), ''), 'No route'),
        LTRIM(RTRIM(CL.Account)),
        CL.Name,
        ISNULL(L.OrderedQty, 0),
        ISNULL(L.InvoicedQty, 0),
        ISNULL(L.OrderedLitres, 0),
        ISNULL(L.InvoicedLitres, 0),
        ISNULL(L.OrderedExclAmnt, 0),
        ISNULL(L.InvoicedExclAmnt, 0),
        ISNULL(L.LostQty, 0),
        ISNULL(L.LostLitres, 0),
        ISNULL(L.LostExclAmnt, 0)
    FROM @orders O
    JOIN [BA_00_LPD_CON].dbo.Client CL ON CL.DCLink = O.AccountID
    -- Inner join: an order without any DC line is not in the report.
    JOIN (
        SELECT AutoIndex,
               SUM(OrderedQty) AS OrderedQty,           SUM(InvoicedQty) AS InvoicedQty,
               SUM(OrderedLitres) AS OrderedLitres,     SUM(InvoicedLitres) AS InvoicedLitres,
               SUM(OrderedExclAmnt) AS OrderedExclAmnt, SUM(InvoicedExclAmnt) AS InvoicedExclAmnt,
               SUM(LostQty) AS LostQty, SUM(LostLitres) AS LostLitres, SUM(LostExclAmnt) AS LostExclAmnt
        FROM @lines
        GROUP BY AutoIndex
    ) L ON L.AutoIndex = O.AutoIndex
    -- The order's DC: the one carrying most of its value.
    CROSS APPLY (
        SELECT TOP 1 LD.DistCentre
        FROM @lines LD
        WHERE LD.AutoIndex = O.AutoIndex
        ORDER BY LD.OrderedExclAmnt DESC, LD.OrderedLitres DESC, LD.DistCentre
    ) DC
    OUTER APPLY (
        SELECT TOP 1 A.idSOAppAudit, A.cUsername, A.cSourceApp, A.dtActionAt, A.iAgentID
        FROM [SOAssistant].dbo._tb_SOOrderAssistantAudit A
        WHERE A.iInvNumAutoIndex = O.AutoIndex
          AND A.cAction = 'CREATE'
        ORDER BY A.idSOAppAudit
    ) AA
    -- App order whose audit row has no iAgentID: match the username to the
    -- agent master (case-insensitive) so it still lands on the right person.
    OUTER APPLY (
        SELECT TOP 1 AN.idAgents
        FROM [BA_00_LPD_CON].dbo._rtblAgents AN
        WHERE AA.idSOAppAudit IS NOT NULL
          AND AA.iAgentID IS NULL
          AND AN.cAgentName COLLATE DATABASE_DEFAULT = AA.cUsername COLLATE DATABASE_DEFAULT
        ORDER BY AN.bAgentActive DESC, AN.idAgents
    ) AN
    CROSS APPLY (
        SELECT AgentID = CASE WHEN AA.idSOAppAudit IS NOT NULL
                              THEN COALESCE(AA.iAgentID, AN.idAgents)
                              ELSE NULLIF(O.CreatedAgentID, 0) END
    ) X
    LEFT JOIN [BA_00_LPD_CON].dbo._rtblAgents AG ON AG.idAgents = X.AgentID;

    RETURN;
END;
GO


-- =============================================================================
-- One-time data migration: copy existing audit rows from the Evolution-side
-- table into the new SOAssistant copy.
--
-- Guards:
--   • Only runs when the source table exists in [BA_00_LPD_CON].
--   • Only runs when the destination is still empty (prevents duplicates on
--     re-run of this script).
--   • Uses SET IDENTITY_INSERT so the original idSOAppAudit values are
--     preserved — any downstream reporting that referenced those IDs stays
--     correct.
--
-- After this script has run once and you've confirmed the row counts match,
-- the Evolution-side table can be dropped by hand with:
--     DROP TABLE [BA_00_LPD_CON].dbo._tb_SOOrderAssistantAudit;
-- (not done here — kept as a manual step so you can verify first).
-- =============================================================================
IF OBJECT_ID('[BA_00_LPD_CON].dbo._tb_SOOrderAssistantAudit', 'U') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM [SOAssistant].dbo._tb_SOOrderAssistantAudit)
BEGIN
    SET IDENTITY_INSERT [SOAssistant].dbo._tb_SOOrderAssistantAudit ON;

    INSERT INTO [SOAssistant].dbo._tb_SOOrderAssistantAudit
        (idSOAppAudit, iInvNumAutoIndex, cOrderNum, cAction, iDocVersion,
         iAgentID, cUsername, cCustomerAccount, fOrderTotalIncl,
         cAppVersion, dtActionAt)
    SELECT
         idSOAppAudit, iInvNumAutoIndex, cOrderNum, cAction, iDocVersion,
         iAgentID, cUsername, cCustomerAccount, fOrderTotalIncl,
         cAppVersion, dtActionAt
    FROM [BA_00_LPD_CON].dbo._tb_SOOrderAssistantAudit;

    SET IDENTITY_INSERT [SOAssistant].dbo._tb_SOOrderAssistantAudit OFF;

    PRINT CONCAT(
        'Migrated ', @@ROWCOUNT,
        ' audit rows from [BA_00_LPD_CON] to [SOAssistant].'
    );
END
ELSE
BEGIN
    PRINT 'Audit migration skipped — source missing or destination already populated.';
END;
GO


-- =============================================================================
-- Permissions — MUST BE RUN ONCE BY A SYSADMIN
-- -----------------------------------------------------------------------------
-- The backend connects to the server with the login configured as DB_USERNAME
-- in the backend's .env. That login already has rights on the Evolution DB
-- (because the ERP uses it), but [SOAssistant] is a brand-new database it
-- has NEVER been granted anything on. Without this block the backend's
-- INSERT into _tb_SOCustomerContactLog (and _tb_SOOrderAssistantAudit) will
-- silently fail — the modal will look like it worked, but no row is written.
--
-- Replace '<app_login>' with the actual login name (whatever DB_USERNAME is)
-- and uncomment the block, OR run it manually after this script.
-- -----------------------------------------------------------------------------
/*
DECLARE @login sysname = N'<app_login>';   -- <-- edit this
DECLARE @sql   nvarchar(max);

-- Create a DB user mapped to that login, if one doesn't already exist.
IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = @login)
BEGIN
    SET @sql = N'CREATE USER ' + QUOTENAME(@login) + N' FOR LOGIN ' + QUOTENAME(@login) + N';';
    EXEC sp_executesql @sql;
END;

-- Read access on all the lookup/history views.
SET @sql = N'GRANT SELECT ON SCHEMA :: dbo TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;

-- Insert access on the two app tables. (No UPDATE/DELETE — these are
-- append-only logs; preventing writes-elsewhere is the whole point of
-- isolating them in [SOAssistant].)
SET @sql = N'GRANT INSERT ON OBJECT :: dbo._tb_SOOrderAssistantAudit TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT ON OBJECT :: dbo._tb_SOCustomerContactLog TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT ON OBJECT :: dbo._tb_SOCustomerAssignmentAudit TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
-- Targets table needs full CRUD since the Analytics Performance screen
-- lets users create / edit / delete targets. Not append-only like the
-- audit tables.
SET @sql = N'GRANT INSERT, UPDATE, DELETE ON OBJECT :: dbo._tb_SOTargets TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
-- AppUsers table — the admin Users & Roles screen does full CRUD
-- (add, change role, deactivate) under the ADMIN role gate.
SET @sql = N'GRANT INSERT, UPDATE, DELETE ON OBJECT :: dbo._tb_SOAppUsers TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
-- Order Import item mappings — upserted / removed from the import screen.
SET @sql = N'GRANT INSERT, UPDATE, DELETE ON OBJECT :: dbo._tb_SOCustomerItemMap TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
-- UPDATE: the PO price differences tab archives lines (dtArchivedAt etc.).
SET @sql = N'GRANT INSERT, UPDATE ON OBJECT :: dbo._tb_SOImportPriceDecision TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT, UPDATE ON OBJECT :: dbo._tb_SOImportDocument TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT, UPDATE ON OBJECT :: dbo._tb_SOImportReview TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
-- Order Import: supervisors correct / accept a retailer's pack size.
SET @sql = N'GRANT INSERT, UPDATE, DELETE ON OBJECT :: dbo._tb_SOImportPackFix TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT ON OBJECT :: dbo._tb_SOPackSizeAudit TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
-- Shoprite EDI: downloaded batches, the inbox, its log and the login block.
SET @sql = N'GRANT INSERT ON OBJECT :: dbo._tb_SOEdiBatch TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT, UPDATE ON OBJECT :: dbo._tb_SOEdiOrder TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT ON OBJECT :: dbo._tb_SOEdiLog TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT, UPDATE ON OBJECT :: dbo._tb_SOEdiState TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
-- Draft orders: saved, re-saved and deleted (incl. the 3-day purge).
SET @sql = N'GRANT INSERT, UPDATE, DELETE ON OBJECT :: dbo._tb_SODraftOrder TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
-- Pricing module (section 5a): batches are created, edited and deleted;
-- the apply procedure is run by the app (start-up + "Apply now").
SET @sql = N'GRANT INSERT, UPDATE, DELETE ON OBJECT :: dbo._tb_SOPriceBatch TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT, UPDATE, DELETE ON OBJECT :: dbo._tb_SOPriceBatchList TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT, UPDATE, DELETE ON OBJECT :: dbo._tb_SOPriceChange TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT ON OBJECT :: dbo._tb_SOPriceApplyLog TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT, DELETE ON OBJECT :: dbo._tb_SOPriceScheduledUse TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT EXECUTE ON OBJECT :: dbo._sp_SOApplyScheduledPrices TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
-- Price Alerts: invoiced lines marked credited / closed (and re-opened).
SET @sql = N'GRANT INSERT, UPDATE, DELETE ON OBJECT :: dbo._tb_SOPriceInvoiceAlert TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
-- Price batch approval: history + the prices as sent for approval.
SET @sql = N'GRANT INSERT, DELETE ON OBJECT :: dbo._tb_SOPriceBatchEvent TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT, DELETE ON OBJECT :: dbo._tb_SOPriceBatchSubmitted TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
-- Broken price-list rows fixed from Price Alerts (log).
SET @sql = N'GRANT INSERT ON OBJECT :: dbo._tb_SOPriceRowFixLog TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
-- Warehouse differences marked "intended" (Price Alerts, 2026-12-12); the
-- pricing-warehouse setting is only read (SELECT on the schema above).
SET @sql = N'GRANT INSERT, UPDATE ON OBJECT :: dbo._tb_SOPriceWhseException TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
-- Warehouses removed from items (Price Alerts, 2026-12-14): history only.
SET @sql = N'GRANT INSERT ON OBJECT :: dbo._tb_SOItemWhseRemoval TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
-- Volume discount contracts (section 5b): deal loads + the write log.
SET @sql = N'GRANT INSERT, UPDATE, DELETE ON OBJECT :: dbo._tb_SODealBatch TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT, UPDATE, DELETE ON OBJECT :: dbo._tb_SODealBatchTarget TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT, UPDATE, DELETE ON OBJECT :: dbo._tb_SODealChange TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT, DELETE ON OBJECT :: dbo._tb_SODealBatchEvent TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT, DELETE ON OBJECT :: dbo._tb_SODealBatchSubmitted TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT ON OBJECT :: dbo._tb_SODealWriteLog TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
-- Access rights: role defaults + per-user changes (Users & Roles, admins).
SET @sql = N'GRANT INSERT, UPDATE, DELETE ON OBJECT :: dbo._tb_SORoleRight TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT, UPDATE, DELETE ON OBJECT :: dbo._tb_SOAppUserRight TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
-- Proposal Documents: register, PDFs (soft-removed) and links (drafts deleted).
SET @sql = N'GRANT INSERT, UPDATE, DELETE ON OBJECT :: dbo._tb_SOProposal TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT, UPDATE, DELETE ON OBJECT :: dbo._tb_SOProposalFile TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT, UPDATE, DELETE ON OBJECT :: dbo._tb_SOProposalLink TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;

PRINT 'Granted SELECT + INSERT on [SOAssistant] to login ' + @login + '.';

-- The Customer Sales History maintenance modal writes directly to the
-- Evolution Client table (3 scalar columns — ulARRoute, ulARTelesalesRep,
-- RepID). On a fresh deploy the backend login almost always already has
-- UPDATE on dbo.Client (because Evolution itself uses this login), but
-- grant it explicitly here just in case:
USE [BA_00_LPD_CON];
SET @sql = N'GRANT UPDATE ON OBJECT :: dbo.Client TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
-- Order Import: a supervisor fixes OUR pack size (StkItem.ulIIPerCrate)
-- when a PO shows it's wrong. That one column only; every change is
-- logged in [SOAssistant].dbo._tb_SOPackSizeAudit.
SET @sql = N'GRANT UPDATE (ulIIPerCrate) ON OBJECT :: dbo.StkItem TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
-- Pricing module: _sp_SOApplyScheduledPrices (run by the app) writes the
-- price list prices — fInclPrice / fExclPrice only.
SET @sql = N'GRANT UPDATE (fInclPrice, fExclPrice) ON OBJECT :: dbo._etblPriceListPrices TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
-- Volume discount contracts: approving a deal load writes Evolution's
-- contract tables. ALTER is needed for SET IDENTITY_INSERT: head-office rows
-- are numbered below the branch ID ranges (services/deals.py, next_id).
SET @sql = N'GRANT INSERT, UPDATE, DELETE, ALTER ON OBJECT :: dbo._etblVDAR TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT, UPDATE, DELETE, ALTER ON OBJECT :: dbo._etblVDLnAR TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
SET @sql = N'GRANT INSERT, UPDATE, DELETE, ALTER ON OBJECT :: dbo._etblVDLnLvlAR TO ' + QUOTENAME(@login) + N';';
EXEC sp_executesql @sql;
USE [SOAssistant];
PRINT 'Granted UPDATE on Client in [BA_00_LPD_CON] to login ' + @login + '.';
*/


-- =============================================================================
-- One-time backfill of dDeliveryDate for pre-existing PLACED rows.
--
-- Rows written before the dDeliveryDate column existed get NULL on migration
-- and are therefore invisible to the Deliveries report's Reason column
-- (which filters strictly by dDeliveryDate — a NULL doesn't match any date
-- range). For PLACED rows we can recover the delivery date from the order
-- itself (InvNum.DeliveryDate on the row sharing cOrderNum). Non-PLACED
-- rows stay NULL because we have no reliable record of what delivery date
-- the rep was prepping for at the time.
--
-- CROSS APPLY TOP 1 picks one row per OrderNum (Evolution splits
-- partially-processed orders across multiple InvNum rows, but they all
-- share the same DeliveryDate).
--
-- Review the row count returned by the SELECT first; run the UPDATE once.
/*
SELECT COUNT(*) AS placed_rows_to_backfill
FROM [SOAssistant].dbo._tb_SOCustomerContactLog
WHERE cOutcome = 'PLACED'
  AND dDeliveryDate IS NULL
  AND cOrderNum IS NOT NULL;

UPDATE log
SET log.dDeliveryDate = x.delivery_date
FROM [SOAssistant].dbo._tb_SOCustomerContactLog log
CROSS APPLY (
    SELECT TOP 1 CAST(inv.DeliveryDate AS DATE) AS delivery_date
    FROM dbo.InvNum inv
    WHERE inv.OrderNum = log.cOrderNum
      AND inv.DocType = 4
) x
WHERE log.cOutcome = 'PLACED'
  AND log.dDeliveryDate IS NULL;
*/


-- =============================================================================
-- One-time backfill: legacy cSourceApp = 'SO_ASSISTANT' -> 'ORDER_ASSISTANT'.
--
-- Before 2026-11-06 every contact-log row was stamped 'SO_ASSISTANT'
-- ("this app"). Safe to relabel because:
--   • Non-PLACED rows are only ever written by the Order Assistant's
--     leave-customer modal -> certainly ORDER_ASSISTANT.
--   • PLACED rows: the table went live 2026-10-23, and Sales Order Entry's
--     "Create a new order" card was disabled from 2026-10-19 until
--     2026-11-06. The only other way Sales Order Entry could create an
--     order was re-using an ARCHIVED order as a template — rare, and not
--     distinguishable after the fact. Accept that small error margin.
--
-- Runs automatically and is idempotent: once relabelled, no rows match
-- 'SO_ASSISTANT' any more, so re-running the script updates nothing.
-- =============================================================================
UPDATE [SOAssistant].dbo._tb_SOCustomerContactLog
SET cSourceApp = 'ORDER_ASSISTANT'
WHERE cSourceApp = 'SO_ASSISTANT';

PRINT CONCAT('Relabelled ', @@ROWCOUNT, ' contact-log rows SO_ASSISTANT -> ORDER_ASSISTANT.');
GO


-- =============================================================================
-- One-time backfill: cSourceApp on pre-existing _tb_SOOrderAssistantAudit
-- rows (NULL because the column didn't exist when they were written).
--
--   • CREATE -> ORDER_ASSISTANT. Audit writes started 2026-10-21, after
--     Sales Order Entry's "Create a new order" card was disabled
--     (2026-10-19). Same archived-order-as-template caveat as the
--     contact-log backfill above.
--   • UPDATE -> SALES_ORDER_ENTRY. Edits always run through the Sales Order
--     Entry screen (the Order Assistant hands the order over to it), which
--     is also what new UPDATE rows are stamped with.
--   • RESCHEDULE / CANCEL stay NULL — they come from the shared order-
--     summary modal, and new rows of those types are NULL too.
--
-- Idempotent: only touches rows still NULL. Run this script BEFORE
-- deploying the backend — if the backend goes first, Sales Order Entry
-- creates written before the column exists would also land NULL and be
-- relabelled ORDER_ASSISTANT here.
-- =============================================================================
UPDATE [SOAssistant].dbo._tb_SOOrderAssistantAudit
SET cSourceApp = CASE cAction
                     WHEN 'CREATE' THEN 'ORDER_ASSISTANT'
                     WHEN 'UPDATE' THEN 'SALES_ORDER_ENTRY'
                 END
WHERE cSourceApp IS NULL
  AND cAction IN ('CREATE', 'UPDATE');

PRINT CONCAT('Backfilled cSourceApp on ', @@ROWCOUNT, ' audit rows.');
GO


-- =============================================================================
-- One-time backfill: canonicalise historical cUsername casing + fill
-- iAgentID on existing target rows.
--
-- Why: audit rows carried whatever casing the user typed at login
-- ("Brendas"), while the Evolution master has it canonically
-- ("BrendaS"). Measurement by cUsername string-matched inconsistently.
-- Going forward we match by iAgentID + canonicalise at login time, but
-- historical data still carries the mismatched values. Running these
-- UPDATEs once fixes the drift.
--
-- Preview-count SELECTs are above each UPDATE; uncomment the block,
-- review the counts, then run the UPDATE.
/*
-- Audit rows with cUsername that doesn't exactly match the Evolution master.
SELECT COUNT(*) AS audit_rows_to_canonicalise
FROM [SOAssistant].dbo._tb_SOOrderAssistantAudit a
JOIN [BA_00_LPD_CON].dbo._rtblAgents g
       ON LOWER(g.cAgentName) = LOWER(a.cUsername)
WHERE a.cUsername <> g.cAgentName COLLATE Latin1_General_CS_AS;

UPDATE a
SET a.cUsername = g.cAgentName
FROM [SOAssistant].dbo._tb_SOOrderAssistantAudit a
JOIN [BA_00_LPD_CON].dbo._rtblAgents g
       ON LOWER(g.cAgentName) = LOWER(a.cUsername)
WHERE a.cUsername <> g.cAgentName COLLATE Latin1_General_CS_AS;

-- Target rows: fill iAgentID from cUsername match + canonicalise text.
SELECT COUNT(*) AS targets_to_fill_agent_id
FROM [SOAssistant].dbo._tb_SOTargets t
JOIN [BA_00_LPD_CON].dbo._rtblAgents g
       ON LOWER(g.cAgentName) = LOWER(t.cUsername)
WHERE t.iAgentID IS NULL
  AND t.cUsername IS NOT NULL;

UPDATE t
SET t.iAgentID = g.idAgents,
    t.cUsername = g.cAgentName
FROM [SOAssistant].dbo._tb_SOTargets t
JOIN [BA_00_LPD_CON].dbo._rtblAgents g
       ON LOWER(g.cAgentName) = LOWER(t.cUsername)
WHERE t.cUsername IS NOT NULL;

-- cCreatedBy audit-trail column — purely for display, canonicalise too.
UPDATE t
SET t.cCreatedBy = g.cAgentName
FROM [SOAssistant].dbo._tb_SOTargets t
JOIN [BA_00_LPD_CON].dbo._rtblAgents g
       ON LOWER(g.cAgentName) = LOWER(t.cCreatedBy)
WHERE t.cCreatedBy <> g.cAgentName COLLATE Latin1_General_CS_AS;
*/


-- =============================================================================
-- Bootstrap first ADMIN — MUST BE RUN ONCE BY HAND on a fresh deploy.
--
-- Login is gated on `_tb_SOAppUsers` membership — if the table is
-- empty, nobody can log in, including whoever would normally promote
-- others. Run this once with the Evolution agent id of your first
-- admin. From then on they can add + role-change everyone else via
-- the Users & Roles screen in the app.
--
-- Find the agent id first:
--   SELECT idAgents, cAgentName
--   FROM [BA_00_LPD_CON].dbo._rtblAgents
--   WHERE cAgentName = '<your-login>';
--
-- Then uncomment + edit the INSERT below:
/*
INSERT INTO [SOAssistant].dbo._tb_SOAppUsers
    (iAgentID, cRole, bActive, cCreatedBy)
VALUES
    (445, 'ADMIN', 1, 'bootstrap');   -- <-- edit the id
*/


-- =============================================================================
-- Pricing module — selling-price decimals = 5 in EVERY branch (runs with
-- this script; 2026-12-04).
--
-- Evolution's Inventory Defaults screen shows each branch inheriting from
-- All Branches, but every branch keeps its OWN row in StDfTbl, and changing
-- All Branches only updates row 0 (Global). The SDK saves an order using the
-- BRANCH row (orders save in 01.HOF), so a 5-decimal price was rounded to the
-- cent: 18.88525 -> 18.89, 12 units R226.68 instead of R226.62. Confirmed on
-- the dev copy 2026-11-15: after this UPDATE, scripts/test_inclusive_order.py
-- gave PASS. A fresh copy of the live data (2026-12-04) had Global below 5
-- too, so every row is set, Global included (the Pricing tab's warning reads
-- all of them).
-- Evolution settings table: get your Sage partner's OK before running this
-- script on production. Safe to re-run: only rows not yet on 5 change.
-- =============================================================================
GO
DECLARE @dec_before int =
    (SELECT COUNT(*) FROM [BA_00_LPD_CON].dbo.StDfTbl WHERE ISNULL(Decimals, 0) <> 5);

UPDATE [BA_00_LPD_CON].dbo.StDfTbl
SET Decimals = 5
WHERE ISNULL(Decimals, 0) <> 5;

PRINT 'Selling-price decimals: ' + CAST(@dec_before AS varchar(10))
    + ' branch row(s) set to 5; '
    + CAST((SELECT COUNT(*) FROM [BA_00_LPD_CON].dbo.StDfTbl WHERE ISNULL(Decimals, 0) <> 5) AS varchar(10))
    + ' still below 5 (expect 0).';
GO


-- =============================================================================
-- Pricing module — SQL Agent job (one-time setup, replaces the 01:00
-- zzPriceUpdates job). Runs _sp_SOApplyScheduledPrices daily at 00:05 so a
-- price effective today is in Evolution before anyone works. The app also
-- runs it on start-up and from "Apply now", so a missed night is caught up.
-- After this job is live: DISABLE the old 01:00 price-update job (it reads
-- zzPriceUpdates, which the app no longer fills).
-- =============================================================================
/*
USE [msdb];
EXEC dbo.sp_add_job        @job_name = N'SOAssistant - apply scheduled prices',
                           @description = N'Writes due Pricing-tab price changes to Evolution (SOAssistant.dbo._sp_SOApplyScheduledPrices).';
EXEC dbo.sp_add_jobstep    @job_name = N'SOAssistant - apply scheduled prices',
                           @step_name = N'Apply', @subsystem = N'TSQL',
                           @database_name = N'SOAssistant',
                           @command = N'EXEC dbo._sp_SOApplyScheduledPrices @AppliedBy = ''SQL Agent'';',
                           @retry_attempts = 3, @retry_interval = 5;   -- minutes
EXEC dbo.sp_add_schedule   @schedule_name = N'Daily 00:05 (SOAssistant prices)',
                           @freq_type = 4, @freq_interval = 1, @active_start_time = 000500;
EXEC dbo.sp_attach_schedule @job_name = N'SOAssistant - apply scheduled prices',
                            @schedule_name = N'Daily 00:05 (SOAssistant prices)';
EXEC dbo.sp_add_jobserver  @job_name = N'SOAssistant - apply scheduled prices';
USE [SOAssistant];
*/


-- =============================================================================
-- Verification
-- =============================================================================
SELECT name FROM [SOAssistant].sys.views  WHERE name LIKE '_vw_SO%' ORDER BY name;
-- Expected 21 rows.

SELECT name FROM [SOAssistant].sys.objects WHERE name LIKE '_fn_SO%' AND type IN ('IF','TF','FN') ORDER BY name;
-- Expected 2 rows: _fn_SOCustomerPriceAsOf, _fn_SOOrderIntake.

SELECT name FROM [SOAssistant].sys.tables WHERE name LIKE '_tb_SO%' ORDER BY name;
-- Expected 9 rows: _tb_SOAppUsers, _tb_SOCustomerAssignmentAudit, _tb_SOCustomerContactLog, _tb_SOCustomerItemMap, _tb_SOImportDocument, _tb_SOImportPriceDecision, _tb_SOImportReview, _tb_SOOrderAssistantAudit, _tb_SOTargets.

-- Row-count sanity check — should match the Evolution-side table.
SELECT 'SOAssistant audit rows' AS label, COUNT(*) AS n
FROM [SOAssistant].dbo._tb_SOOrderAssistantAudit
UNION ALL
SELECT 'Evolution audit rows (source)', COUNT(*)
FROM [BA_00_LPD_CON].dbo._tb_SOOrderAssistantAudit;


-- =============================================================================
-- Cleanup — _vw_SORouteCustomerDaily was replaced by inline aggregation on
-- the base _vw_SOCustomerInvoiceHistory view (see Analytics → Customer
-- History endpoint). Safe to drop if it was previously created.
-- =============================================================================
IF OBJECT_ID('[SOAssistant].dbo._vw_SORouteCustomerDaily', 'V') IS NOT NULL
    DROP VIEW _vw_SORouteCustomerDaily;
GO

-- ============================================================================
-- Selling Price Defaults
-- ============================================================================
CREATE OR ALTER VIEW _vw_SOSellingPriceDecimals AS
SELECT Decimals SellingPriceDecimals 
FROM [BA_00_LPD_CON].dbo.StDfTbl
WHERE idStDfTbl = 1
