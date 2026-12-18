# PLAT-0025: focused admin order improvements

Migration `20261223120000_admin_order_improvements.sql` (additive: three private tables, new functions; earlier definitions saved in `private.release_function_backups`).
Backup `supabase/release/plat0025_backup.sql` (`backup_v15`), rollback `supabase/release/plat0025_rollback.sql`.

## 1. Deposit on the subtotal after the discount
The ORIGINAL gross total still picks the tier and percentage; the percentage is applied to gross - discount (round half up, never below the policy minimum, never above that subtotal).
`private.deposit_quote(total, discount)` is used by `order_pricing_quote` (create), `transition_block_reason` and `admin.transition_order` (confirmation). The TS twin is `depositQuote(gross, policy, discount)`
in `src/lib/platform/pricing.ts`. Example: 16,073.00 less 1,093.00 = 14,980.00 at 60 % = 8,988.00; balance 5,992.00. A confirmed order keeps the deposit it recorded; payments are never touched.
`admin.preview_deposit(bigint)` is unchanged (the deployed website calls it); the discount-aware preview is `admin.preview_deposit_after_discount`. Loyalty-credit policy unchanged.
Orders created but not yet confirmed before this release keep the provisional deposit they were saved with until confirmation, when the new rule applies.

## 2. Status change
Cause of the slow "Deposit confirmed": `transitionOrderAction` called `revalidatePath` three times, so the action response carried the whole re-rendered order page (about 275 KB, measured) and the
button stayed "Updating…" until it had all arrived (the same pattern as the deletion bottleneck of PLAT-0023). The action now answers in about 100 bytes; the form reloads the page itself after success, a
lost answer is reconciled through the read-only `POST /admin/order-status`, and the form stays closed while a request is pending or saved.

## 3. Packages
`private.order_package_labels` (admin-only contents label, saved without a tracking update), `admin.set_package_contents`, `admin.order_package_labels` (a separate read, so `admin.order_packages` is byte-identical),
`admin.delete_order_package` (archives the whole record in `private.order_package_archive`, closes the numbering, refuses the last package, refuses once history is read-only). One "+" button after the tabs; Delete package
under the selected package; tabs, "+" and the form share one selection (`package-selection.tsx`).

## 4. Amount paid now
`private.order_amount_paid_now`, `admin.add_order_paid_now / void_order_paid_now / order_paid_now` (finance permissions, owner only). Nothing else reads the table (a test enforces it). Second summary bar,
two view toggle buttons, three entry types in order Purchase Cost | Amount paid now | Cashback.
