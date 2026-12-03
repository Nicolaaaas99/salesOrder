/******************************************************************************
 RESET DEAL (VOLUME DISCOUNT) TEST DATA — DEV / TEST DATABASES ONLY.
 ------------------------------------------------------------------------------
 Undoes everything approved deal loads wrote to Evolution's contract tables,
 newest first, from _tb_SODealWriteLog:
   ADD / SPLIT     the line (and its price level) is deleted
   END / MOVE /
   SHORTEN         the line gets its old dates back
   DELETE          the removed line is put back (same line number, old dates,
                   old price, incl/excl)
   CONTRACT_NEW    the contract is deleted, if it has no lines left
   CONTRACT_EDIT   NOT undone (only a summary was logged) — check the name /
                   on hold / description of those contracts by hand
 Then deletes every deal load, its history and the log.

 Lines changed in Evolution since the app wrote them are still put back as
 above — run it only on dev, straight after testing.

 How to run (SSMS, connected to the DEV server):
   a. Run it as it is: @Go = 0 only SHOWS what would be undone.
   b. Set @Go = 1 and run it again (one transaction: an error undoes it all).
******************************************************************************/
USE [SOAssistant];
SET NOCOUNT ON;
SET XACT_ABORT ON;

DECLARE @Go BIT = 0;   -- 1 = do it

IF @@SERVERNAME NOT LIKE '%NJ_Coetzee%'
BEGIN
    RAISERROR('This is not the dev server (%s). Nothing done.', 16, 1, @@SERVERNAME);
    RETURN;
END;

SELECT L.idLog, L.idBatch, L.cTargetCode, L.iContractID, L.cAction, L.iVDLnID, L.cStockCode,
       L.dOldEff, L.dOldExp, L.dNewEff, L.dNewExp, L.fOldPrice, L.fNewPrice, L.cInclExcl, L.cNote, L.cBy, L.dtAt
FROM dbo._tb_SODealWriteLog L
ORDER BY L.idLog DESC;

IF @Go = 0
BEGIN
    PRINT 'Preview only (the rows above are undone newest first). Set @Go = 1 to reset.';
    RETURN;
END;

BEGIN TRANSACTION;

DECLARE @id BIGINT, @action VARCHAR(14), @line INT, @contract INT, @code VARCHAR(20),
        @oe DATE, @ox DATE, @op FLOAT, @ie CHAR(1), @lvl INT, @n INT = 0;

DECLARE c CURSOR LOCAL FAST_FORWARD FOR
    SELECT idLog, cAction, iVDLnID, iContractID, cStockCode, dOldEff, dOldExp, fOldPrice, cInclExcl
    FROM dbo._tb_SODealWriteLog ORDER BY idLog DESC;
OPEN c;
FETCH NEXT FROM c INTO @id, @action, @line, @contract, @code, @oe, @ox, @op, @ie;
WHILE @@FETCH_STATUS = 0
BEGIN
    IF @action IN ('ADD', 'SPLIT')
    BEGIN
        DELETE FROM [BA_00_LPD_CON].dbo._etblVDLnLvlAR WHERE iVDLnID = @line;
        DELETE FROM [BA_00_LPD_CON].dbo._etblVDLnAR WHERE IDVDLn = @line;
    END
    ELSE IF @action IN ('END', 'MOVE', 'SHORTEN')
        UPDATE [BA_00_LPD_CON].dbo._etblVDLnAR SET dEffDate = @oe, dExpDate = @ox WHERE IDVDLn = @line;
    ELSE IF @action = 'DELETE'
       AND NOT EXISTS (SELECT 1 FROM [BA_00_LPD_CON].dbo._etblVDLnAR WHERE IDVDLn = @line)
    BEGIN
        SET IDENTITY_INSERT [BA_00_LPD_CON].dbo._etblVDLnAR ON;
        INSERT INTO [BA_00_LPD_CON].dbo._etblVDLnAR
            (IDVDLn, iVDID, iStockID, iStGroupID, iCurrencyID, dEffDate, dExpDate, bUseStockPrc,
             cEnterInclExcl, bIncremental, bStockAll, _etblVDLnAR_iBranchID,
             _etblVDLnAR_dCreatedDate, _etblVDLnAR_dModifiedDate)
        SELECT @line, @contract, S.StockLink, 0, 0, @oe, @ox, 1, ISNULL(@ie, 'I'), 0, 0, 1,
               SYSUTCDATETIME(), SYSUTCDATETIME()
        FROM [BA_00_LPD_CON].dbo.StkItem S
        WHERE S.Code COLLATE DATABASE_DEFAULT = @code COLLATE DATABASE_DEFAULT;
        SET IDENTITY_INSERT [BA_00_LPD_CON].dbo._etblVDLnAR OFF;

        SELECT @lvl = ISNULL(MAX(IDVDLnLvl), 0) + 1
        FROM [BA_00_LPD_CON].dbo._etblVDLnLvlAR WHERE IDVDLnLvl < 100000000;
        SET IDENTITY_INSERT [BA_00_LPD_CON].dbo._etblVDLnLvlAR ON;
        INSERT INTO [BA_00_LPD_CON].dbo._etblVDLnLvlAR
            (IDVDLnLvl, iVDLnID, iLevel, fQuantity, fPriceDisc, iVDUOMID,
             _etblVDLnLvlAR_dCreatedDate, _etblVDLnLvlAR_dModifiedDate)
        VALUES (@lvl, @line, 1, 1, @op, 0, SYSUTCDATETIME(), SYSUTCDATETIME());
        SET IDENTITY_INSERT [BA_00_LPD_CON].dbo._etblVDLnLvlAR OFF;
    END
    ELSE IF @action = 'CONTRACT_NEW'
       AND NOT EXISTS (SELECT 1 FROM [BA_00_LPD_CON].dbo._etblVDLnAR WHERE iVDID = @contract)
        DELETE FROM [BA_00_LPD_CON].dbo._etblVDAR WHERE IDVD = @contract;

    SET @n += 1;
    FETCH NEXT FROM c INTO @id, @action, @line, @contract, @code, @oe, @ox, @op, @ie;
END;
CLOSE c;
DEALLOCATE c;

DELETE FROM dbo._tb_SODealWriteLog;
DELETE FROM dbo._tb_SODealBatch;    -- targets, lines, events, snapshots cascade
DBCC CHECKIDENT ('dbo._tb_SODealBatch',      RESEED, 0) WITH NO_INFOMSGS;
DBCC CHECKIDENT ('dbo._tb_SODealChange',     RESEED, 0) WITH NO_INFOMSGS;
DBCC CHECKIDENT ('dbo._tb_SODealBatchEvent', RESEED, 0) WITH NO_INFOMSGS;
DBCC CHECKIDENT ('dbo._tb_SODealWriteLog',   RESEED, 0) WITH NO_INFOMSGS;

COMMIT TRANSACTION;
PRINT CONCAT('Undone ', @n, ' logged Evolution changes; deal loads deleted.');
