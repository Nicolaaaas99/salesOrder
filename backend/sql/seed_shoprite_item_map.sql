-- =============================================================================
-- Shoprite (Checkers) EDI item mappings, worked out from Evolution.
--
-- The current Checkers EDI has already created the downloaded Shoprite
-- orders in Evolution (InvNum.ExtOrderNum = Shoprite's order number). Each
-- Shoprite line (view _vw_SOEdiOrderLine, from the order JSON stored at
-- fetch) is paired with the Evolution line it became: same order number, same
-- quantity in units, unit price incl within 2c. An article gets the stock
-- code that pairs in at least 80% of its orders and clearly beats any other.
-- Ties (two products always ordered together at the same qty and price) are
-- settled by leaving out codes another article clearly won or already has.
-- Existing mappings are never changed.
--
-- Fast version (2026-12-09): the view (which parses JSON on every read) is
-- read ONCE into #sr, the Evolution lines are fetched ONCE for exactly those
-- order numbers into #evo, and every step is a temp table instead of a CTE
-- (SQL Server re-runs a CTE each time it's referenced). If every Shoprite
-- line is already mapped it stops after step 1. Same result as the CTE
-- query it replaces (compared on the dev copy).
--
-- @apply = 0: only shows what would be added.   @apply = 1: adds them.
-- Undo: DELETE FROM [SOAssistant].dbo._tb_SOCustomerItemMap WHERE cCreatedBy = 'EDI-SEED';
-- =============================================================================
USE [BA_00_LPD_CON];
SET NOCOUNT ON;

DECLARE @apply BIT = 0;            -- <-- 1 to insert

-- 1. Shoprite lines, read from the view once.
DROP TABLE IF EXISTS #sr;
SELECT  OrderNo         COLLATE DATABASE_DEFAULT AS OrderNo,
        Article         COLLATE DATABASE_DEFAULT AS Article,
        Description,
        Units,
        UnitIncl,
        MappedStockCode COLLATE DATABASE_DEFAULT AS MappedStockCode
INTO    #sr
FROM    [SOAssistant].dbo._vw_SOEdiOrderLine
WHERE   Article IS NOT NULL;

IF NOT EXISTS (SELECT 1 FROM #sr WHERE MappedStockCode IS NULL)
BEGIN
    SELECT 'Every Shoprite line is already mapped: nothing to add.' AS Result,
           (SELECT COUNT(DISTINCT Article) FROM #sr) AS Articles,
           (SELECT COUNT(DISTINCT OrderNo) FROM #sr) AS Orders;
    RETURN;
END;

-- 2. The Evolution lines of those orders, fetched once (originals and
--    split-order copies; crates left out).
DROP TABLE IF EXISTS #ord;
SELECT DISTINCT OrderNo INTO #ord FROM #sr;
CREATE UNIQUE CLUSTERED INDEX IX_ord ON #ord (OrderNo);

DROP TABLE IF EXISTS #evo;
SELECT DISTINCT
        N.ExtOrderNum            AS OrderNo,
        LTRIM(RTRIM(S.Code))     AS StockCode,
        L.fQuantity              AS Qty,
        L.fUnitPriceIncl         AS UnitIncl
INTO    #evo
FROM    dbo.InvNum N
JOIN    #ord O                  ON O.OrderNo     = N.ExtOrderNum
JOIN    dbo._btblInvoiceLines L ON L.iInvoiceID  = N.AutoIndex
JOIN    dbo.StkItem S           ON S.StockLink   = L.iStockCodeID
WHERE   N.DocType = 4
  AND   S.Code <> '999000';
CREATE CLUSTERED INDEX IX_evo ON #evo (OrderNo);

-- 3. Pairs: in how many of the article's orders each code pairs up.
DROP TABLE IF EXISTS #pairs;
SELECT  s.Article, e.StockCode, COUNT(DISTINCT s.OrderNo) AS Votes
INTO    #pairs
FROM    #sr s
JOIN    #evo e
  ON    e.OrderNo = s.OrderNo
 AND    ABS(e.Qty      - s.Units)    < 0.0001
 AND    ABS(e.UnitIncl - s.UnitIncl) <= 0.02
GROUP BY s.Article, e.StockCode;

DROP TABLE IF EXISTS #orders;
SELECT  Article, COUNT(DISTINCT OrderNo) AS Orders, MAX(Description) AS Descr,
        MAX(MappedStockCode) AS MappedNow
INTO    #orders
FROM    #sr
GROUP BY Article;

-- 4. First pick, codes taken, second pick (same rules as before).
DROP TABLE IF EXISTS #taken;
WITH rank1 AS (
    SELECT  p.*, o.Orders,
            ROW_NUMBER() OVER (PARTITION BY p.Article ORDER BY p.Votes DESC, p.StockCode) AS rn,
            LEAD(p.Votes) OVER (PARTITION BY p.Article ORDER BY p.Votes DESC, p.StockCode) AS NextVotes
    FROM    #pairs p JOIN #orders o ON o.Article = p.Article
)
SELECT Article, StockCode INTO #taken FROM rank1
WHERE  rn = 1 AND Votes >= 0.8 * Orders AND (NextVotes IS NULL OR NextVotes < Votes)
UNION
SELECT Article, MappedNow FROM #orders WHERE MappedNow IS NOT NULL;

DROP TABLE IF EXISTS #pick;
WITH rank2 AS (
    SELECT  p.*,
            ROW_NUMBER() OVER (PARTITION BY p.Article ORDER BY p.Votes DESC, p.StockCode) AS rn,
            LEAD(p.Votes) OVER (PARTITION BY p.Article ORDER BY p.Votes DESC, p.StockCode) AS NextVotes
    FROM    #pairs p
    WHERE   NOT EXISTS (SELECT 1 FROM #taken t
                        WHERE t.StockCode = p.StockCode AND t.Article <> p.Article)
)
SELECT  o.Article, o.Descr, r.StockCode, r.Votes, o.Orders, r.NextVotes
INTO    #pick
FROM    #orders o
JOIN    rank2 r ON r.Article = o.Article AND r.rn = 1
WHERE   o.MappedNow IS NULL                               -- never overwrite a mapping
  AND   r.Votes >= 0.8 * o.Orders                         -- pairs in at least 80% of its orders
  AND  (r.NextVotes IS NULL OR r.NextVotes < r.Votes);    -- and clearly beats any other code

-- 5. Add them (only with @apply = 1).
IF @apply = 1
BEGIN
    INSERT INTO [SOAssistant].dbo._tb_SOCustomerItemMap
        (cScope, cCustomerAccount, cCustCode, cCustItemCode, cCustDescription, cStockCode, cCreatedBy)
    SELECT 'GROUP:Checkers', NULL, '', Article, LEFT(Descr, 200), StockCode, 'EDI-SEED'
    FROM   #pick;
    PRINT CONCAT(@@ROWCOUNT, ' mappings added.');
END;

-- 6. What was (or would be) added, and what's still not mapped after it.
SELECT 'ADD' AS Action, p.Article, p.Descr AS ShopriteDescription, p.StockCode,
       S.Description_1 AS StockDescription, p.Votes, p.Orders
FROM   #pick p
LEFT JOIN dbo.StkItem S ON S.Code = p.StockCode
UNION ALL
SELECT 'STILL NOT MAPPED (map on the screen)', o.Article, o.Descr, NULL, NULL, NULL, o.Orders
FROM   #orders o
WHERE  o.MappedNow IS NULL AND NOT EXISTS (SELECT 1 FROM #pick p WHERE p.Article = o.Article)
ORDER BY 1, 3;
