/**
 * Phase 13C — the Expenses view: bills recorded as paid when recorded.
 *
 * READ-ONLY by design. An expense is CREATED through POST /bills (with
 * `recordedAsExpense`) and posted and paid through POST /bills/:id/approve —
 * the bill paths — so there is no second write path to the same ledger
 * effect. Mounted behind requirePermission("bills"): who may see purchases has
 * one answer, not two.
 */
import { Router } from "express";
import { expensesController } from "../controllers/expenses.controller";

const router = Router();

router.get("/", expensesController.list);

export default router;
