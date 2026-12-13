/**
 * Customers controller — HTTP orchestration only. No business logic, no DB.
 * Async throws propagate to the centralized errorHandler (Express 5).
 */
import type { Request, Response } from "express";
import { CreateCustomerBody, ListCustomerPickerQueryParams, ListCustomersQueryParams, UpdateCustomerBody } from "@workspace/api-zod";
import { parseListQuery } from "../lib/listQuery";
import { peekPermissions } from "../lib/rbac";
import { fieldAccess } from "../lib/fieldClasses/access";
import { customersService } from "../services/customers.service";
import { paymentsService } from "../services/payments.service";
import { customerStatementService } from "../services/customerStatement.service";
import { advanceInvoicesService } from "../services/advanceInvoices.service";
import { requireIdParam } from "../lib/httpParams";
import { BadRequestError } from "../lib/errors";

export const customersController = {
  /**
   * 19B S2b (v4 D9 (a)): a picker's rows — id, name, Arabic name and VAT number only. 🔴 19C B1 (B4): parsed with
   * `parseListQuery`, so `is_active=false` is the inactive customers (the generated coercion read it as true).
   */
  async picker(req: Request, res: Response) {
    const { is_active, ...rest } = parseListQuery(ListCustomerPickerQueryParams, req.query, {
      list: "customer picker", listAr: "قائمة اختيار العملاء", integers: ["limit", "offset"], booleans: ["is_active"],
    });
    res.json(await customersService.picker({ ...rest, isActive: is_active }));
  },
  /** 19B S2b: the reader role's read level and write ability for each customer field (never a value). */
  fieldAccess(req: Request, res: Response) {
    res.json(fieldAccess("customers", req.tenant!.role, peekPermissions()));
  },
  /**
   * 🔴 19C B1 (#22/#24): the query is parsed with the GENERATED schema (`parseListQuery`), so every bound the spec
   * declares is the one enforced — the search's length, the sort and direction enums, a page of 1–200 — plus whole
   * numbers, and booleans read as written (`true`/`false` only; the generated coercion would read "false" as true).
   */
  async list(req: Request, res: Response) {
    const q = parseListQuery(ListCustomersQueryParams, req.query, {
      list: "customer list", listAr: "قائمة العملاء", integers: ["limit", "offset"],
      booleans: ["is_active", "overdue", "has_credit", "has_deposit"],
    });
    res.json(
      await customersService.list({
        search: q.search,
        isActive: q.is_active,
        overdue: q.overdue,
        hasCredit: q.has_credit,
        hasDeposit: q.has_deposit,
        sort: q.sort,
        dir: q.dir,
        limit: q.limit,
        offset: q.offset,
      }),
    );
  },

  async get(req: Request, res: Response) {
    const out = await customersService.getById(requireIdParam(req));
    res.json(out);
  },

  /** D-4: deposits and credit-note balances, shown apart — never one "credit" figure. */
  async credits(req: Request, res: Response) {
    res.json(await paymentsService.customerCredits(requireIdParam(req)));
  },
  async statement(req: Request, res: Response) {
    const { date_from, date_to } = req.query as Record<string, string | undefined>;
    res.json(await customerStatementService.statement(requireIdParam(req), { from: date_from || undefined, to: date_to || undefined }));
  },
  /** AP-2: open advance tax invoices (386) of this customer — the final invoice's picker. */
  async advanceInvoices(req: Request, res: Response) {
    res.json(await advanceInvoicesService.openForCustomer(requireIdParam(req)));
  },

  // 🔴 Contract batch 2: the body is validated against the GENERATED schema, so
  // the constraint the spec declares is the constraint the server enforces
  // (§3: a declared-but-unenforced constraint reads as coverage twice).
  async create(req: Request, res: Response) {
    const body = CreateCustomerBody.safeParse(req.body);
    if (!body.success) throw new BadRequestError(body.error.message);
    const row = await customersService.create(body.data);
    res.status(201).json(row);
  },

  async update(req: Request, res: Response) {
    const body = UpdateCustomerBody.safeParse(req.body);
    if (!body.success) throw new BadRequestError(body.error.message);
    const row = await customersService.update(requireIdParam(req), body.data);
    res.json(row);
  },

  async remove(req: Request, res: Response) {
    await customersService.remove(requireIdParam(req));
    res.status(204).send();
  },
};
