-- =============================================================================
-- Shoprite (Checkers) EDI item mappings: DATA for production.
--
-- Shoprite article number (BUYER_ASSIGNED_ITEMID) -> our stock code, for the
-- Checkers group (scope GROUP:Checkers, supplier code blank: EDI lines key on
-- the article number). Built on the dev copy; this carries them to live.
--
-- RUN ORDER on production: soassistant_setup.sql first (tables + views), then this
-- script once. Safe to run again:
--   * articles not mapped yet are added (cCreatedBy 'EDI-DATA');
--   * articles already mapped are left alone, and listed at the end when live
--     has them on a DIFFERENT stock code, so you can decide which is right.
-- Undo: DELETE FROM [SOAssistant].dbo._tb_SOCustomerItemMap WHERE cCreatedBy = 'EDI-DATA';
--
-- -----------------------------------------------------------------------------
-- REFRESH THE LIST before go-live (after more mapping on dev): run this on
-- DEV (Results to Grid), copy the one cell it returns, and paste it over the
-- rows between "INSERT INTO @m VALUES" and the ";" below.
--
--   SELECT STRING_AGG(CAST(CONCAT(' (''', cCustItemCode, ''', ''', LTRIM(RTRIM(cStockCode)),
--              ''', N''', REPLACE(ISNULL(cCustDescription, ''), '''', ''''''), ''')')
--              AS NVARCHAR(MAX)), ',' + CHAR(13) + CHAR(10))
--          WITHIN GROUP (ORDER BY cCustDescription)
--   FROM [SOAssistant].dbo._tb_SOCustomerItemMap
--   WHERE cScope = 'GROUP:Checkers' AND cCustCode = '';
--
-- Last refreshed: 2026-12-09, 78 articles (every article in the first 40
-- Shoprite QA orders; checked against the lines the current EDI created in
-- Evolution). Note: 124 and 180 are inactive in Evolution today; their lines
-- show "not an active stock item" until they're activated.
-- =============================================================================
SET NOCOUNT ON;

DECLARE @m TABLE (article VARCHAR(40) PRIMARY KEY, stock VARCHAR(20), descr NVARCHAR(200));
INSERT INTO @m (article, stock, descr) VALUES
 ('10943729', '337', N'DAIRY MIX FLAV-O-EDEN 1.5L, ORNG BRST'),
 ('10943732', '342', N'DAIRY MIX FLAV-O-EDEN 1.5L, PASN PINE'),
 ('10943731', '352', N'DAIRY MIX FLAV-O-EDEN 1.5L, PCH MANIA'),
 ('10943730', '357', N'DAIRY MIX FLAV-O-EDEN 1.5L, TROP TRT'),
 ('10531015', '335', N'DAIRY MIX FLAV-O-EDEN 350ML, ORANGE'),
 ('10531014', '350', N'DAIRY MIX FLAV-O-EDEN 350ML, PEACH'),
 ('10531013', '340', N'DAIRY MIX FLAV-O-EDEN 350ML, PINE'),
 ('10531012', '355', N'DAIRY MIX FLAV-O-EDEN 350ML, TROPICAL'),
 ('10236808', '336', N'DAIRY MIX FLAV-O-EDEN 500ML, ORANGE'),
 ('10236809', '341', N'DAIRY MIX FLAV-O-EDEN 500ML, P APLE'),
 ('10236810', '351', N'DAIRY MIX FLAV-O-EDEN 500ML, PEACH'),
 ('10236811', '356', N'DAIRY MIX FLAV-O-EDEN 500ML, TROPICAL'),
 ('10479177', '114', N'DAIRY SNACK DRINK HYJO 2L, APRICOT'),
 ('10530742', '112', N'DAIRY SNACK DRINK HYJO 2L, CHOC'),
 ('10479299', '110', N'DAIRY SNACK DRINK HYJO 2L, SBERRY'),
 ('10540040', '131', N'DAIRY SNACK DRINK HYJO 2L,BANANA'),
 ('10138569', '622', N'DAIRY SNACK DRINK HYJO 350ML, APRICOT'),
 ('10138568', '630', N'DAIRY SNACK DRINK HYJO 350ML, BANANA'),
 ('10138571', '628', N'DAIRY SNACK DRINK HYJO 350ML, CHOC'),
 ('10138567', '620', N'DAIRY SNACK DRINK HYJO 350ML, SBERRY'),
 ('10127889', '122', N'DAIRY SNACK DRINK HYJO 500ML, APRICOT'),
 ('10127888', '124', N'DAIRY SNACK DRINK HYJO 500ML, BANANA'),
 ('10127886', '120', N'DAIRY SNACK DRINK HYJO 500ML, SBERRY'),
 ('10156457', '136', N'DAIRY SNACK FLAV-O-EDEN 1KG, APRICOT'),
 ('10416827', '133', N'DAIRY SNACK FLAV-O-EDEN 1KG, CHOC CHIP'),
 ('10416826', '138', N'DAIRY SNACK FLAV-O-EDEN 1KG, FRT CTAIL'),
 ('10156456', '135', N'DAIRY SNACK FLAV-O-EDEN 1KG, SBERRY'),
 ('10128934', '142', N'DAIRY SNACK FLAV-O-EDEN 500G, APRICOT'),
 ('10219786', '150', N'DAIRY SNACK FLAV-O-EDEN 500G, CHOC CHIP'),
 ('10219785', '146', N'DAIRY SNACK FLAV-O-EDEN 500G, FRT CTAIL'),
 ('10128935', '140', N'DAIRY SNACK FLAV-O-EDEN 500G, SBERRY'),
 ('10160024', '193', N'DAIRY SNACK FLAV-O-EDEN 6X100ML, FRT CKT'),
 ('10160027', '194', N'DAIRY SNACK FLAV-O-EDEN 6X100ML, MIXED'),
 ('10160026', '190', N'DAIRY SNACK FLAV-O-EDEN 6X100ML, SBERRY'),
 ('10793961', '113', N'DAIRY SNACK VAN CUSTARD HYJO 2KG'),
 ('10889156', '613', N'D-SNACK DRINK HYJO 200ML SACH, VAN FUDGE'),
 ('10889155', '610', N'D-SNACK DRINK HYJO 200ML SACHET, STRAWB'),
 ('10139964', '003', N'FRESH MILK F/C LIMPOPO 1L BOTTLE'),
 ('10149742', '002', N'FRESH MILK F/C LIMPOPO 2L BOTTLE'),
 ('10149741', '001', N'FRESH MILK F/C LIMPOPO 4L BOTTLE'),
 ('10139965', '005', N'FRESH MILK F/C LIMPOPO 500ML BOTTLE'),
 ('10419581', '049', N'FRS MILK BLEND LIMPOPO 4L, ORNG'),
 ('10419575', '079', N'FRS MILK BLEND LIMPOPO 4L, PCH'),
 ('10419580', '059', N'FRS MILK BLEND LIMPOPO 4L, PINE'),
 ('10419570', '099', N'FRS MILK BLEND LIMPOPO 4L, TROP'),
 ('10149747', '020', N'FRT NECTAR FLAV-O-EDEN 2L BOT, 20%GUAVA'),
 ('10157215', '325', N'JUICE 100% FLAV-O-EDEN 1.5L, APPLE'),
 ('10943508', '322', N'JUICE 100% FLAV-O-EDEN 1.5L, CRANBERRY'),
 ('10157033', '320', N'JUICE 100% FLAV-O-EDEN 1.5L, FRT CTAIL'),
 ('10157214', '310', N'JUICE 100% FLAV-O-EDEN 1.5L, GUAVA'),
 ('10157034', '330', N'JUICE 100% FLAV-O-EDEN 1.5L, MANGO ORNG'),
 ('10157027', '326', N'JUICE 100% FLAV-O-EDEN 500ML, APPLE'),
 ('10943507', '323', N'JUICE 100% FLAV-O-EDEN 500ML, CRANBERRY'),
 ('10157024', '321', N'JUICE 100% FLAV-O-EDEN 500ML, FRT CTAIL'),
 ('10157026', '311', N'JUICE 100% FLAV-O-EDEN 500ML, GUAVA'),
 ('10157023', '331', N'JUICE 100% FLAV-O-EDEN 500ML, MANGO ORNG'),
 ('10195569', '014', N'MAAS MED CEAM LIMPOPO 4L BOTTLE'),
 ('10248746', '012', N'MAAS MED CREAM LIMPOPO 1L BOTTLE'),
 ('10126624', '011', N'MAAS MED CREAM LIMPOPO 2L BOTTLE'),
 ('10126623', '013', N'MAAS MED CREAM LIMPOPO 500ML BOTTLE'),
 ('10800509', '554', N'MAGEU LIMPOPO 1KG, BANANA'),
 ('10800508', '552', N'MAGEU LIMPOPO 1KG, CREAM'),
 ('10800510', '550', N'MAGEU LIMPOPO 1KG, MABELE'),
 ('10800511', '556', N'MAGEU LIMPOPO 1KG, MORINGA'),
 ('10797434', '555', N'MAGEU LIMPOPO 500G, BANANA'),
 ('10797433', '553', N'MAGEU LIMPOPO 500G, CREAM'),
 ('10797435', '551', N'MAGEU LIMPOPO 500G, MABELE'),
 ('10943727', '560', N'MAGEU MPESU LIMPOPO 500G BOT'),
 ('10138752', '062', N'MLK BLN LIMPIE 500ML BOT, PINE'),
 ('10157022', '102', N'MLK BLN LIMPIE 500ML BOT, TROP PUNCH'),
 ('10767211', '152', N'MULTIGRN BLEND HYJO 1L, BANANA'),
 ('10767212', '158', N'MULTIGRN BLEND HYJO 1L, MORINGA'),
 ('10767210', '161', N'MULTIGRN BLEND HYJO 1L, VANILLA&CRM'),
 ('10767215', '153', N'MULTIGRN BLEND HYJO 500G, BANANA'),
 ('10767216', '159', N'MULTIGRN BLEND HYJO 500G, MORINGA'),
 ('10767214', '162', N'MULTIGRN BLEND HYJO 500G, VANILLA&CRM'),
 ('10149746', '022', N'NECTAR GUAVA 20% FLAV-O-EDEN 500ML'),
 ('10699596', '180', N'YOGHURT PLAIN FULL CREAM HYJO 1KG TUB');

-- Add the articles live doesn't have yet.
INSERT INTO [SOAssistant].dbo._tb_SOCustomerItemMap
    (cScope, cCustomerAccount, cCustCode, cCustItemCode, cCustDescription, cStockCode, cCreatedBy)
SELECT 'GROUP:Checkers', NULL, '', m.article, m.descr, m.stock, 'EDI-DATA'
FROM   @m m
WHERE  NOT EXISTS (
        SELECT 1 FROM [SOAssistant].dbo._tb_SOCustomerItemMap x
        WHERE x.cScope = 'GROUP:Checkers' AND x.cCustCode = '' AND x.cCustItemCode = m.article);
PRINT CONCAT(@@ROWCOUNT, ' mappings added.');

-- Articles live already has on a different stock code (left alone: check them).
SELECT m.article, m.descr, x.cStockCode AS live_stock_code, m.stock AS this_script,
       x.cCreatedBy, x.dtCreatedAt
FROM   @m m
JOIN   [SOAssistant].dbo._tb_SOCustomerItemMap x
       ON x.cScope = 'GROUP:Checkers' AND x.cCustCode = '' AND x.cCustItemCode = m.article
WHERE  LTRIM(RTRIM(x.cStockCode)) <> m.stock;

-- Stock codes the script maps that aren't items in this Evolution (check them).
SELECT m.article, m.descr, m.stock
FROM   @m m
WHERE  NOT EXISTS (SELECT 1 FROM [BA_00_LPD_CON].dbo.StkItem S WHERE S.Code = m.stock);
