/******************************************************************************
 RESET PRICING TEST DATA — DEV / TEST DATABASES ONLY. NEVER RUN ON PRODUCTION.
 ------------------------------------------------------------------------------
 Starts the Pricing module on a clean slate:
   1. (optional) puts Evolution's price-list prices back to what they were
      BEFORE the app first changed them (from _tb_SOPriceApplyLog). A row is
      only put back if it still holds the price the app last wrote, so a
      price someone changed in Evolution afterwards is left alone.
   2. deletes every price batch, change, apply log, scheduled-price use,
      price alert, batch event and approval snapshot, and restarts the
      numbering (the next batch is #1).

 It does NOT touch sales orders already saved (their lines keep the prices
 they were saved with) or volume discount deals.

 How to run (SSMS, connected to the DEV server):
   a. Run it as it is: @Go = 0 only SHOWS what would happen.
   b. Read the output. Set @Go = 1 (and @RestoreEvolutionPrices as you want)
      and run it again. Everything is one transaction: an error undoes it all.
******************************************************************************/
USE [SOAssistant];
SET NOCOUNT ON;
SET XACT_ABORT ON;

DECLARE @Go                     BIT = 0;   -- 1 = do it
DECLARE @RestoreEvolutionPrices BIT = 1;   -- 1 = put Evolution's prices back first

IF @@SERVERNAME NOT LIKE '%NJ_Coetzee%'
BEGIN
    -- Safety: the dev server. Edit this line deliberately for another TEST server.
    RAISERROR('This is not the dev server (%s). Nothing done.', 16, 1, @@SERVERNAME);
    RETURN;
END;

-- The price each Evolution row had before the app's FIRST change, and the
-- price the app LAST wrote to it.
IF OBJECT_ID('tempdb..#restore') IS NOT NULL DROP TABLE #restore;
SELECT F.cStockCode, F.cPriceListName, F.cWhseCode,
       F.fOldPriceExcl AS RestoreExcl, F.fOldPriceIncl AS RestoreIncl,
       L.fNewPriceIncl AS AppLastIncl
INTO #restore
FROM (SELECT cStockCode, cPriceListName, cWhseCode, fOldPriceExcl, fOldPriceIncl,
             ROW_NUMBER() OVER (PARTITION BY cStockCode, cPriceListName, cWhseCode ORDER BY idLog) AS rn
      FROM dbo._tb_SOPriceApplyLog) F
JOIN (SELECT cStockCode, cPriceListName, cWhseCode, fNewPriceIncl,
             ROW_NUMBER() OVER (PARTITION BY cStockCode, cPriceListName, cWhseCode ORDER BY idLog DESC) AS rn
      FROM dbo._tb_SOPriceApplyLog) L
     ON L.cStockCode = F.cStockCode AND L.cPriceListName = F.cPriceListName
    AND L.cWhseCode = F.cWhseCode AND L.rn = 1
WHERE F.rn = 1
  AND F.fOldPriceIncl IS NOT NULL;

-- ---------------------------------------------------------------- preview
SELECT 'Batches' AS what, COUNT(*) AS n FROM dbo._tb_SOPriceBatch
UNION ALL SELECT 'Batch price lists',      COUNT(*) FROM dbo._tb_SOPriceBatchList
UNION ALL SELECT 'Price changes',          COUNT(*) FROM dbo._tb_SOPriceChange
UNION ALL SELECT 'Apply log rows',         COUNT(*) FROM dbo._tb_SOPriceApplyLog
UNION ALL SELECT 'Scheduled-price uses',   COUNT(*) FROM dbo._tb_SOPriceScheduledUse
UNION ALL SELECT 'Price alerts dealt with', COUNT(*) FROM dbo._tb_SOPriceInvoiceAlert
UNION ALL SELECT 'Batch events',           COUNT(*) FROM dbo._tb_SOPriceBatchEvent
UNION ALL SELECT 'Approval snapshots',     COUNT(*) FROM dbo._tb_SOPriceBatchSubmitted
UNION ALL SELECT 'Broken rows fixed',      COUNT(*) FROM dbo._tb_SOPriceRowFixLog;

-- Evolution rows that would be put back (Action = 'yes') or left alone
-- because someone changed them after the app did ('changed since - left').
SELECT R.cPriceListName AS PriceList, R.cStockCode AS StockCode, R.cWhseCode AS Whse,
       PRIC.fInclPrice AS NowIncl, R.RestoreIncl, R.RestoreExcl,
       CASE WHEN PRIC.idPriceListPrices IS NULL THEN 'row gone - left'
            WHEN ABS(PRIC.fInclPrice - R.AppLastIncl) < 0.000005 THEN 'yes'
            ELSE 'changed since - left' END AS Action
FROM #restore R
LEFT JOIN [BA_00_LPD_CON].dbo._etblPriceListName PN
       ON PN.cName COLLATE DATABASE_DEFAULT = R.cPriceListName COLLATE DATABASE_DEFAULT
LEFT JOIN [BA_00_LPD_CON].dbo.StkItem STK
       ON STK.Code COLLATE DATABASE_DEFAULT = R.cStockCode COLLATE DATABASE_DEFAULT
LEFT JOIN [BA_00_LPD_CON].dbo.WhseMst WH
       ON WH.Code COLLATE DATABASE_DEFAULT = R.cWhseCode COLLATE DATABASE_DEFAULT
LEFT JOIN [BA_00_LPD_CON].dbo._etblPriceListPrices PRIC
       ON PRIC.iPriceListNameID = PN.IDPriceListName
      AND PRIC.iStockID = STK.StockLink
      AND PRIC.iWarehouseID = CASE WHEN R.cWhseCode = 'All' THEN 0 ELSE WH.WhseLink END
ORDER BY R.cPriceListName, R.cStockCode, R.cWhseCode;

IF @Go = 0
BEGIN
    PRINT 'Preview only. Set @Go = 1 to reset.';
    RETURN;
END;

-- ---------------------------------------------------------------- reset
BEGIN TRANSACTION;

IF @RestoreEvolutionPrices = 1
BEGIN
    UPDATE PRIC
    SET fInclPrice = R.RestoreIncl,
        fExclPrice = R.RestoreExcl
    FROM [BA_00_LPD_CON].dbo._etblPriceListPrices PRIC
    JOIN [BA_00_LPD_CON].dbo._etblPriceListName PN ON PN.IDPriceListName = PRIC.iPriceListNameID
    JOIN [BA_00_LPD_CON].dbo.StkItem STK ON STK.StockLink = PRIC.iStockID
    LEFT JOIN [BA_00_LPD_CON].dbo.WhseMst WH ON WH.WhseLink = PRIC.iWarehouseID
    JOIN #restore R
         ON R.cPriceListName COLLATE DATABASE_DEFAULT = PN.cName COLLATE DATABASE_DEFAULT
        AND R.cStockCode     COLLATE DATABASE_DEFAULT = STK.Code COLLATE DATABASE_DEFAULT
        AND R.cWhseCode      COLLATE DATABASE_DEFAULT = ISNULL(WH.Code, 'All') COLLATE DATABASE_DEFAULT
    WHERE ABS(PRIC.fInclPrice - R.AppLastIncl) < 0.000005;
    PRINT CONCAT('Evolution price rows put back: ', @@ROWCOUNT);
END;

-- Broken price-list rows fixed from Price Alerts: put the old excl / incl
-- back (newest fix first), only where the row still holds what the fix wrote.
IF @RestoreEvolutionPrices = 1
BEGIN
    UPDATE PRIC
    SET fExclPrice = F.fOldExcl, fInclPrice = F.fOldIncl
    FROM [BA_00_LPD_CON].dbo._etblPriceListPrices PRIC
    JOIN (SELECT *, ROW_NUMBER() OVER (PARTITION BY iPriceListID, iStockID, iWarehouseID ORDER BY idFix) AS rn
          FROM dbo._tb_SOPriceRowFixLog) F
         ON F.iPriceListID = PRIC.iPriceListNameID AND F.iStockID = PRIC.iStockID
        AND F.iWarehouseID = PRIC.iWarehouseID AND F.rn = 1
    WHERE ABS(PRIC.fInclPrice - (SELECT TOP 1 L.fNewIncl FROM dbo._tb_SOPriceRowFixLog L
                                 WHERE L.iPriceListID = F.iPriceListID AND L.iStockID = F.iStockID
                                   AND L.iWarehouseID = F.iWarehouseID ORDER BY L.idFix DESC)) < 0.000005;
    PRINT CONCAT('Broken-row fixes put back: ', @@ROWCOUNT);
END;
DELETE FROM dbo._tb_SOPriceRowFixLog;
DELETE FROM dbo._tb_SOPriceInvoiceAlert;
DELETE FROM dbo._tb_SOPriceScheduledUse;
DELETE FROM dbo._tb_SOPriceApplyLog;
DELETE FROM dbo._tb_SOPriceBatchEvent;      -- cascades from the batch too
DELETE FROM dbo._tb_SOPriceBatchSubmitted;
DELETE FROM dbo._tb_SOPriceChange;
DELETE FROM dbo._tb_SOPriceBatchList;
DELETE FROM dbo._tb_SOPriceBatch;

-- Numbering starts again at 1.
DBCC CHECKIDENT ('dbo._tb_SOPriceBatch',          RESEED, 0) WITH NO_INFOMSGS;
DBCC CHECKIDENT ('dbo._tb_SOPriceChange',         RESEED, 0) WITH NO_INFOMSGS;
DBCC CHECKIDENT ('dbo._tb_SOPriceApplyLog',       RESEED, 0) WITH NO_INFOMSGS;
DBCC CHECKIDENT ('dbo._tb_SOPriceScheduledUse',   RESEED, 0) WITH NO_INFOMSGS;
DBCC CHECKIDENT ('dbo._tb_SOPriceInvoiceAlert',   RESEED, 0) WITH NO_INFOMSGS;
DBCC CHECKIDENT ('dbo._tb_SOPriceBatchEvent',     RESEED, 0) WITH NO_INFOMSGS;

COMMIT TRANSACTION;
PRINT 'Pricing test data reset. Restart the backend (or wait 30 s) so nothing cached is shown.';
