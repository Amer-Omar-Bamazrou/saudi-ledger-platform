import type { Request, Response } from "express";
import { ListExpensesQueryParams } from "@workspace/api-zod";
import { expensesService } from "../services/expenses.service";
import { parseListQuery } from "../lib/listQuery";

export const expensesController = {
  /** 19C B1: the query is parsed with the GENERATED schema — every bound the spec states is enforced (400). */
  async list(req: Request, res: Response) {
    const q = parseListQuery(ListExpensesQueryParams, req.query, {
      list: "expense list", listAr: "قائمة المصروفات", integers: ["vendor_id", "expense_account_id", "limit", "offset"], dates: ["date_from", "date_to"],
    });
    res.json(
      await expensesService.list({
        status: q.status, q: q.q || undefined, vendorId: q.vendor_id, expenseAccountId: q.expense_account_id,
        inputVatStateIs: q.input_vat_state, dateFrom: q.date_from, dateTo: q.date_to, limit: q.limit, offset: q.offset,
      }),
    );
  },
};
