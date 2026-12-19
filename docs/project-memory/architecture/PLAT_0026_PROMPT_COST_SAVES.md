# PLAT-0026: prompt saves in the costs area

Cause: `addCostSimpleAction` revalidated the order page after all three writes (Purchase Cost, Cashback, Amount paid now), so each answer carried the re-rendered order page (115-125 KB measured locally) and the
Saving… state lasted until the page was drawn; on the hosted DEV the page render is many database round trips, which made the delay intermittent. Same cause as the Deposit confirmed fix (PLAT-0025).

Fix: the action no longer revalidates (answer 104-176 bytes). `SimpleCostForm` refreshes the rows and totals with a separate action (`refreshOrderViewAction`) started only after the save has settled (React joins
overlapping transitions); the entry type, table view and panel stay (client state). The entry type posted is a hidden field (React resets a form after each save, which put a radio back to Purchase Cost).
A lost answer is reconciled through the read-only `POST /admin/entry-status` (looks the entry id up in the existing costs / cashback / Amount paid now reads); a later Save reuses the same entry id, so the
database's repeat check cannot save it twice. A failed write keeps what was typed. A 6 s safety net reloads the page if a refresh is left unfinished (seen after a deliberately lost-and-retried save).
Removal actions (Remove on a cost, cashback or private entry) are unchanged and still revalidate.
