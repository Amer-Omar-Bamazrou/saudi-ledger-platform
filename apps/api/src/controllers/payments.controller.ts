import type { Request, Response } from "express";
import { isCalendarDate } from "@workspace/shared";
import { ReceivePaymentBody, AllocatePaymentBody, ApplyCreditNoteBody, UnallocateBody, RefundCustomerBody, ClassifyPaymentBody, CreateAdvanceInvoiceBody, ListPaymentsQueryParams, ListRefundsQueryParams } from "@workspace/api-zod";
import { paymentsService } from "../services/payments.service";
import { advanceInvoicesService } from "../services/advanceInvoices.service";
import { depositReviewService, endOfMonth } from "../services/depositReview.service";
import { requireIdParam } from "../lib/httpParams";
import { BadRequestError } from "../lib/errors";
import { parseListQuery } from "../lib/listQuery";

/** Bodies are validated against the GENERATED schemas — the spec's constraint is the server's. */
function parseOr400<T>(result: { success: true; data: T } | { success: false; error: { issues: { path: (string | number)[]; message: string }[] } }): T {
  if (result.success) return result.data;
  throw new BadRequestError(result.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
}

export const paymentsController = {
  /** 19C B1: the query is parsed with the GENERATED schema — every bound the spec states is enforced (400). */
  async list(req: Request, res: Response) {
    const q = parseListQuery(ListPaymentsQueryParams, req.query, {
      list: "payment list", listAr: "قائمة المقبوضات", integers: ["customer_id", "limit", "offset"], dates: ["date_from", "date_to"],
    });
    res.json(
      await paymentsService.list({
        customerId: q.customer_id, dateFrom: q.date_from, dateTo: q.date_to,
        allocationState: q.allocation_state, classification: q.classification, limit: q.limit, offset: q.offset,
      }),
    );
  },

  async get(req: Request, res: Response) {
    res.json(await paymentsService.get(requireIdParam(req)));
  },

  async receive(req: Request, res: Response) {
    const body = parseOr400(ReceivePaymentBody.safeParse(req.body));
    res.status(201).json(await paymentsService.receive(body, req.session?.userId ?? null));
  },

  async allocate(req: Request, res: Response) {
    const body = parseOr400(AllocatePaymentBody.safeParse(req.body));
    res.json(await paymentsService.allocate(requireIdParam(req), body, req.session?.userId ?? null));
  },

  /** Apply a credit note's unconsumed balance to invoices of the same customer. */
  async applyCredit(req: Request, res: Response) {
    const body = parseOr400(ApplyCreditNoteBody.safeParse(req.body));
    res.json(await paymentsService.applyCreditNote(requireIdParam(req), body, req.session?.userId ?? null));
  },

  async creditApplications(req: Request, res: Response) {
    res.json(await paymentsService.creditNoteApplications(requireIdParam(req)));
  },

  // ── Phase A ──
  async getAllocation(req: Request, res: Response) {
    res.json(await paymentsService.allocation(requireIdParam(req)));
  },

  async unallocate(req: Request, res: Response) {
    const body = parseOr400(UnallocateBody.safeParse(req.body));
    res.json(await paymentsService.unallocate(requireIdParam(req), body, req.session?.userId ?? null));
  },

  // ── Phase C ──
  async refund(req: Request, res: Response) {
    const body = parseOr400(RefundCustomerBody.safeParse(req.body));
    res.status(201).json(await paymentsService.refund(body, req.session?.userId ?? null));
  },

  // ── AP-1: deposit classification and the VAT-review list ──
  async classify(req: Request, res: Response) {
    const body = parseOr400(ClassifyPaymentBody.safeParse(req.body));
    res.json(await paymentsService.classify(requireIdParam(req), body, req.session?.userId ?? null));
  },

  async classificationHistory(req: Request, res: Response) {
    res.json(await paymentsService.classificationHistory(requireIdParam(req)));
  },

  /** AP-2 — a DRAFT advance tax invoice (386) for part or all of a receipt's advance deposit. */
  async createAdvanceInvoice(req: Request, res: Response) {
    const body = parseOr400(CreateAdvanceInvoiceBody.safeParse(req.body));
    res.status(201).json(await advanceInvoicesService.createFromReceipt(requireIdParam(req), body, req.session?.userId ?? null));
  },

  /** `period_to` (YYYY-MM) frames receipts up to the end of that month; `as_of` (YYYY-MM-DD) wins when both are given. */
  async depositReview(req: Request, res: Response) {
    const { period_to, as_of, customer_id } = req.query as Record<string, string>;
    const customerId = customer_id ? Number(customer_id) : undefined;
    if (customer_id && (!Number.isInteger(customerId) || customerId! <= 0)) throw new BadRequestError("customer_id must be a positive integer");
    // G18's one definition of a real day: the shape alone admits 2026-02-31 and month 13.
    if (period_to && !(/^\d{4}-\d{2}$/.test(period_to) && isCalendarDate(`${period_to}-01`))) throw new BadRequestError("period_to must be YYYY-MM");
    if (as_of && !isCalendarDate(as_of)) throw new BadRequestError("as_of must be YYYY-MM-DD");
    const asOf = as_of || (period_to ? endOfMonth(period_to) : null);
    res.json(await depositReviewService.review({ asOf, customerId }));
  },

  async getRefund(req: Request, res: Response) {
    res.json(await paymentsService.getRefund(requireIdParam(req)));
  },

  async listRefunds(req: Request, res: Response) {
    const q = parseListQuery(ListRefundsQueryParams, req.query, { list: "refund list", listAr: "قائمة المبالغ المردودة", integers: ["customer_id", "limit", "offset"] });
    res.json(await paymentsService.listRefunds({ customerId: q.customer_id, limit: q.limit, offset: q.offset }));
  },
};
