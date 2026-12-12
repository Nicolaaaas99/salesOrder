# Pricing Go-Live: Checks by Hand on the Server

Run `check_pricing_golive.sql` first (read-only, SSMS, as a sysadmin, `@AppLogin` = `DB_USERNAME` from `backend\.env`). It covers the database, the SQL Agent job, permissions, backups and the prices. These are the checks a script can't do. Nothing here changes anything.

## App version
- [ ] `https://<server>/version.json` shows the commit you last deployed, and `git log -1` in `C:\inetpub\salesOrder` shows the same one.
- [ ] `git status` in `C:\inetpub\salesOrder` is clean (a changed file blocks the next `deploy.ps1`).
- [ ] The browser shows the same version after Ctrl+F5 (Pricing has the **Price Enquiry** card and **Update Evolution on**).

## Backend keeps running
The backend is not a Windows service: IIS starts it (httpPlatformHandler) on the **first `/api` request** after the app pool starts.
- [ ] Services: **World Wide Web Publishing Service** and **SQL Server Agent** are *Running* and *Automatic*.
- [ ] IIS → Application Pools → **SalesOrderPool** → Advanced Settings: note **Start Mode**, **Idle Time-out** (default 20 min) and **Regular Time Interval** (recycle). With the defaults the backend stops when nobody uses it and starts again on the next click. That's fine, as long as the SQL Agent job runs (it doesn't need the app).
- [ ] After a reboot: open the app once, log in, and check Pricing shows no **overdue** warning.

## Start-up catch-up log
- [ ] Open the newest `C:\inetpub\salesOrder\backend\logs\stdout_*.log` and search for `Pricing: start-up`.
  - `start-up applied due price changes: {...}`: a missed night was caught up (the job didn't run that night).
  - `start-up apply skipped: <error>`: it **failed**. Send the error to the developer.
  - Nothing: nothing was due (normal).
- [ ] Check script line **5. Who wrote prices to Evolution**: most runs should be `SQL Agent`. Only `app start-up` / names = the job isn't doing it.

## Configuration (`C:\inetpub\salesOrder\backend\.env`), look only
- [ ] `DB_SERVER` / `COMPANY_DATABASE=BA_00_LPD_CON` point at live; `DB_USERNAME` is the login you gave the check script.
- [ ] `DEV_SKIP_SDK_LOGIN` is **not** set.
- [ ] `SHOPRITE_EDI_ENABLED` is **not** set (EDI stays off).
- [ ] `DLL_PATH`, `LICENSE_KEY`, `LICENSE_CODE` are set. Saving an order works (the SDK registration hasn't expired).

## People
- [ ] Check script **D7**: everyone with *Price batches: approve* / *Volume discount contracts: approve* should have it, and nobody is missing. Change it in Users & Roles → Access.
- [ ] At least **two** approvers for prices (holidays), and nobody approves only their own drafts unless that's agreed.

## Evolution
- [ ] Inventory Defaults: selling-price decimals show **5** (the script checks every branch row).
- [ ] The old **01:00 zzPriceUpdates** job: if the script says *INFO: no job step mentions zzPriceUpdates*, look at the SQL Agent job list by eye for the old price job and confirm it is **disabled**.
