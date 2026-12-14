/******************************************************************************
 Pricing round 2, Phase 3 (2026-12-12): pricing-warehouse setting +
 "difference is intended" exceptions. Run on live BEFORE deploying the app
 (the app works without it too: no table = 01.HOF_MAK main + 01.HOF_POL).

 Same blocks as backend/sql/soassistant_setup.sql (safe to re-run: creates only
 what is missing; never changes existing rows). Running soassistant_setup.sql
 end to end does the same.

 Check after:
   SELECT * FROM [SOAssistant].dbo._tb_SOPricingWarehouse;   -- 49 MAIN, 48 PRICING
   SELECT COUNT(*) FROM [SOAssistant].dbo._tb_SOPriceWhseException;   -- 0
******************************************************************************/
USE [SOAssistant];
GO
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
    VALUES (49, 'MAIN', 1, 'rollout'), (48, 'PRICING', 2, 'rollout');
GO
IF OBJECT_ID('[SOAssistant].dbo._tb_SOPriceWhseException', 'U') IS NULL
BEGIN
    CREATE TABLE [SOAssistant].dbo._tb_SOPriceWhseException (
        idException   INT IDENTITY(1,1) NOT NULL,
        iPriceListID  INT            NOT NULL,
        iStockID      INT            NOT NULL,
        cStockCode    VARCHAR(20)    NOT NULL,
        iMainWhseID   INT            NOT NULL,
        iOtherWhseID  INT            NOT NULL,
        fMainIncl     DECIMAL(19, 5) NOT NULL,
        fOtherIncl    DECIMAL(19, 5) NOT NULL,
        fMainAlso     DECIMAL(19, 5) NULL,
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
SELECT W.iWhseID, M.Code, W.cRole, W.iSort
FROM [SOAssistant].dbo._tb_SOPricingWarehouse W
LEFT JOIN [BA_00_LPD_CON].dbo.WhseMst M ON M.WhseLink = W.iWhseID
ORDER BY W.iSort;
