# Refunds: owner acceptance checklist (synthetic DEV data only)

Use the DEV Preview with **made-up names and amounts only**. Nothing here sends money. Each step says what you should see. If anything differs, stop and report which step.

## A. Record a partial refund
1. Create a synthetic customer and an order of **QAR 3,390** (any one item). Confirm it, record the full payment (cash), move it to **Delivered / Collected**, and add a direct cost of **QAR 2,900**.
2. Open **Orders**. The order shows a **Refund** action. Open the order: you see **Issue refund** at the top.
3. Press **Issue refund**. Check the page shows: order amount QAR 3,390.00, paid QAR 3,390.00, previous refunds QAR 0.00, refundable QAR 3,390.00, the sentence *"Recording a refund does not send any money…"*, the methods (Cash, Fawran, Bank transfer, Card, Other), and a preview of the financial and loyalty impact.
4. Choose **Partial**, amount **220**, method **Fawran**, a reason, status **Recorded, money not returned yet**, tick the acknowledgement, **Record**. You land on the refund page with the status **pending**.
5. On the order the badge says **Refund pending**; revenue is **unchanged**. Press **Confirm refund** on the refund page (date today, tick the acknowledgement). The order now says **Partially refunded**.

## B. The numbers
6. **Orders -> Financial performance** for the month: Gross revenue QAR 3,390.00, Refunds QAR 220.00, Net revenue **QAR 3,170.00**, direct costs unchanged **QAR 2,900.00**, profit **QAR 270.00** (not 490.00).
7. **Payments -> Refunds**: the refund is listed with its reference `RF-…`; try the filters (status, method, full or partial, dates, search by the order number).
8. Open the customer: **Refunds** and **net spending** show the QAR 220.00.

## C. Limits and mistakes
9. Try to refund QAR 3,171 on the same order: it is refused (more than what is left). Try the same refund twice by pressing Record twice: only one is recorded.
10. Record a second refund as **Recorded, not returned yet**, then **Cancel** it: the amount can be refunded again.
11. On the first refund use **Correct** (type `CORRECT`): the refund is withdrawn from the books and the message says it **did not return any money**.

## D. Points
12. Before confirming a refund, look at the **points preview**. Nothing is changed unless you choose *Take the points back*; a customer who already spent the points shows *blocked* and the refund still stands.

## E. The historical import
13. **Import orders** -> upload a synthetic CSV with a sale and two refund rows (a Refund column, one refund with a blank revenue). The review shows **Sales, Full refunds, Partial refunds, Unallocated historical refunds, Existing duplicates, Rows needing a decision**, gross sales revenue, total refunds, net revenue, direct costs and adjusted profit.
14. A refund row that could belong to a sale offers **"Where does it belong?"**: choose the sale or *None (unallocated)*. It is **never** linked by name alone.
15. **Check without importing** passes; then import with the typed phrase and the *really returned* statement. The refunds are confirmed on the dates in the file and appear in **Payments -> Refunds**.

## F. The customer's view and the PDF
16. Open the refund page and the **Receipt (PDF)** link: a returned refund is a **Refund receipt**; a pending one is a **Refund record (pending)** that says the money has **not** been returned. Both say they are not a tax invoice.
17. (Optional) Give the customer a claim code, sign in as them: the order page shows **Refunds**, a pending one as *"Recorded: not returned yet"*, and no note, cost or margin.

## G. Deletion still works
18. With the DEV test-data window open (only if you open it), delete the synthetic order: its refunds go with it and the totals stay consistent.
