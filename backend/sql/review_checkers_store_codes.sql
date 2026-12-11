-- =============================================================================
-- Review: Checkers store codes (Client.ucARStoreCode) that clash with other
-- customers. READ ONLY: only SELECTs, nothing is changed.
--
-- Why: Shoprite's EDI sends the branch number unpadded ("1030"); the import
-- pads it to 5 characters ("01030") and looks for the customer with that
-- store code. Old accounts that carry the same store in another form (e.g.
-- CHC005 '1030' next to CHE05D '01030') can be picked by mistake, or make the
-- store check ambiguous.
--
-- 1. Summary.
-- 2. Every Checkers customer whose store code matches another customer's,
--    with how they match:
--      SAME CODE         identical store code
--      SAME WHEN PADDED  the same once padded to 5 ('1030' = '01030')
--      LAST 4 ONLY       only the last 4 characters agree ('15238' vs '5238'):
--                        usually DIFFERENT stores, check before changing
--    plus each account's last order date, to see which one is still used.
-- 3. Checkers customers whose own code is shorter than 5 (should be padded),
--    and whether padding it would clash with another customer.
-- =============================================================================
USE [BA_00_LPD_CON];
SET NOCOUNT ON;

IF OBJECT_ID('tempdb..#c') IS NOT NULL DROP TABLE #c;
SELECT  C.DCLink,
        LTRIM(RTRIM(C.Account))                                   AS Account,
        C.Name,
        LTRIM(RTRIM(ISNULL(C.ulARCorpGroup, '')))                 AS CorpGroup,
        LTRIM(RTRIM(C.ucARStoreCode))                             AS StoreCode,
        CASE WHEN LEN(LTRIM(RTRIM(C.ucARStoreCode))) BETWEEN 1 AND 4
             THEN RIGHT('00000' + LTRIM(RTRIM(C.ucARStoreCode)), 5)
             ELSE LTRIM(RTRIM(C.ucARStoreCode)) END               AS Padded,
        RIGHT(LTRIM(RTRIM(C.ucARStoreCode)), 4)                   AS Last4,
        (SELECT MAX(N.OrderDate) FROM dbo.InvNum N
         WHERE N.AccountID = C.DCLink AND N.DocType = 4)           AS LastOrder
INTO    #c
FROM    dbo.Client C
WHERE   LTRIM(RTRIM(ISNULL(C.ucARStoreCode, ''))) NOT IN ('', '0', '00', '000', '0000', '00000');

IF OBJECT_ID('tempdb..#pairs') IS NOT NULL DROP TABLE #pairs;
SELECT  CASE WHEN o.StoreCode = c.StoreCode THEN 'SAME CODE'
             WHEN o.Padded    = c.Padded    THEN 'SAME WHEN PADDED'
             ELSE 'LAST 4 ONLY' END                AS MatchType,
        c.Account, c.Name, c.CorpGroup, c.StoreCode, c.LastOrder,
        o.Account   AS OtherAccount, o.Name AS OtherName, o.CorpGroup AS OtherCorpGroup,
        o.StoreCode AS OtherStoreCode, o.LastOrder AS OtherLastOrder
INTO    #pairs
FROM    #c c
JOIN    #c o ON o.Last4 = c.Last4 AND o.DCLink <> c.DCLink
WHERE   c.CorpGroup = 'Checkers';

-- 1. Summary
SELECT MatchType, COUNT(*) AS Pairs, COUNT(DISTINCT Account) AS CheckersAccounts
FROM #pairs GROUP BY MatchType ORDER BY MatchType;

-- 2. The clashes (SAME CODE / SAME WHEN PADDED first: those are the ones the
--    EDI store check can trip over).
SELECT *
FROM   #pairs
ORDER BY CASE MatchType WHEN 'SAME CODE' THEN 0 WHEN 'SAME WHEN PADDED' THEN 1 ELSE 2 END,
         RIGHT('00000' + StoreCode, 5), Account;

-- 3. Checkers customers whose store code is shorter than 5 characters, and
--    whether padding it would clash with another customer's code.
SELECT  c.Account, c.Name, c.StoreCode, c.Padded AS PaddedCode, c.LastOrder,
        o.Account AS AlreadyOnPaddedCode, o.Name AS ItsName, o.CorpGroup AS ItsCorpGroup,
        o.LastOrder AS ItsLastOrder
FROM    #c c
LEFT JOIN #c o ON o.StoreCode = c.Padded AND o.DCLink <> c.DCLink
WHERE   c.CorpGroup = 'Checkers' AND LEN(c.StoreCode) < 5
ORDER BY c.Padded, c.Account;

-- 4. Store codes (padded) held by MORE THAN ONE Checkers customer. The EDI
--    import only picks a customer by itself when exactly one Checkers
--    customer has the store's code; these make the user choose every time.
SELECT  c.Padded AS StoreCode, c.Account, c.Name, c.StoreCode AS AsStored, c.LastOrder
FROM    #c c
WHERE   c.CorpGroup = 'Checkers'
  AND   (SELECT COUNT(*) FROM #c x WHERE x.CorpGroup = 'Checkers' AND x.Padded = c.Padded) > 1
ORDER BY c.Padded, c.LastOrder DESC;

-- -----------------------------------------------------------------------------
-- OPTIONAL FIX (commented out; this one CHANGES Evolution): pad the Checkers
-- store codes that are shorter than 5 where NO other customer already has the
-- padded code (section 3 rows with AlreadyOnPaddedCode empty). The rest need
-- a person to decide which account is the real one.
-- -----------------------------------------------------------------------------
/*
UPDATE C
SET    C.ucARStoreCode = RIGHT('00000' + LTRIM(RTRIM(C.ucARStoreCode)), 5)
FROM   dbo.Client C
WHERE  LTRIM(RTRIM(ISNULL(C.ulARCorpGroup, ''))) = 'Checkers'
  AND  LEN(LTRIM(RTRIM(C.ucARStoreCode))) BETWEEN 1 AND 4
  AND  NOT EXISTS (
        SELECT 1 FROM dbo.Client O
        WHERE O.DCLink <> C.DCLink
          AND LTRIM(RTRIM(O.ucARStoreCode)) = RIGHT('00000' + LTRIM(RTRIM(C.ucARStoreCode)), 5));
*/
