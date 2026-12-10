import type { Request, Response } from "express";
import { purchaseOrdersService } from "../services/purchaseOrders.service";
import { purchaseOrderConversionService } from "../services/purchaseOrderConversion.service";
import { ListPurchaseOrdersQueryParams } from "@workspace/api-zod";
import { can } from "../lib/rbac";
import { parseListQuery } from "../lib/listQuery";
/** Validated, not merely coerced — see lib/httpParams. */
import { requireIdParam as requireId } from "../lib/httpParams";

export const purchaseOrdersController = {
  /**
   * 🔴 19C B1: the query is parsed with the GENERATED schema (`parseListQuery`), so every bound the spec declares is
   * the one enforced — the status and outcome enums, a supplier id of at least 1, the search's length, the billing
   * state, the date pattern, a page of 1–200 — plus whole numbers, real days, and `expired` read as written. Anything
   * else is a 400 in both languages, never a silent "no filter" (an unknown `status` used to filter on nothing).
   */
  async list(req: Request, res: Response) {
    const q = parseListQuery(ListPurchaseOrdersQueryParams, req.query, {
      list: "purchase-order list", listAr: "قائمة أوامر الشراء",
      integers: ["vendor_id", "limit", "offset"], dates: ["date_from", "date_to"], booleans: ["expired"],
    });
    /** `status=converted` is derived from the conversion rows — see the repository. */
    const converted = q.status === "converted";
    res.json(
      await purchaseOrdersService.list({
        status: converted ? undefined : q.status,
        converted: converted || undefined,
        vendorId: q.vendor_id,
        outcome: q.outcome,
        search: q.search,
        dateFrom: q.date_from,
        dateTo: q.date_to,
        billingState: q.billing_state,
        expired: q.expired,
        limit: q.limit,
        offset: q.offset,
      }),
    );
  },

  async get(req: Request, res: Response) {
    res.json(await purchaseOrdersService.getById(requireId(req)));
  },

  async create(req: Request, res: Response) {
    /**
     * 🔴 NO AUTO-APPROVE. A create makes a DRAFT, for every role.
     *
     * This used to take `autoApprove` from the RBAC matrix, so an approver's
     * create ISSUED the document in one call. Owner decision (2026-08-28):
     * removed entirely. Its justification expired when M22 gave the product a
     * real approve button, and what was left contradicted M10's own principle —
     * **approval is an act about a specific document, and auto-approve made it
     * an act about a setting**. On invoices it was also two-thirds of AUD-13's
     * severity: it is the leg that turned a thin form from annoying into
     * unrecoverable, minting an ICV and a ZATCA stamp from a single create call.
     *
     * One extra click on a legal document is not a cost worth arguing about.
     */
    const out = await purchaseOrdersService.create(req.body, req.session?.userId ?? null);
    res.status(201).json(out);
  },

  async update(req: Request, res: Response) {
    res.json(await purchaseOrdersService.update(requireId(req), req.body));
  },

  async submit(req: Request, res: Response) {
    res.json(await purchaseOrdersService.submit(requireId(req), req.session?.userId ?? null));
  },

  async approve(req: Request, res: Response) {
    res.json(await purchaseOrdersService.approve(requireId(req), req.session?.userId ?? null));
  },

  async sendBack(req: Request, res: Response) {
    const note = (req.body as { note?: string })?.note;
    res.json(await purchaseOrdersService.sendBack(requireId(req), req.session?.userId ?? null, note));
  },

  async reject(req: Request, res: Response) {
    await purchaseOrdersService.reject(requireId(req), req.session?.userId ?? null);
    res.status(204).send();
  },

  /** 🔴 CANCELLED, not "declined" — we withdraw an order; the supplier does not refuse it. */
  async cancel(req: Request, res: Response) {
    res.json(await purchaseOrdersService.setOutcome(requireId(req), "cancelled"));
  },

  async close(req: Request, res: Response) {
    res.json(await purchaseOrdersService.setOutcome(requireId(req), "closed"));
  },

  async reopen(req: Request, res: Response) {
    res.json(await purchaseOrdersService.reopen(requireId(req)));
  },

  /**
   * Record the supplier's bill against this order.
   *
   * 🔴 No `can(...)` check, and that is the point: the bill is ALWAYS a draft,
   * for every role. Posting a bill moves AP and claims input VAT, and a
   * conversion cannot be undone.
   */
  async convert(req: Request, res: Response) {
    const out = await purchaseOrderConversionService.convert(
      requireId(req),
      req.body ?? {},
      req.session?.userId ?? null,
    );
    res.status(201).json(out);
  },

  async conversions(req: Request, res: Response) {
    res.json(await purchaseOrderConversionService.history(requireId(req)));
  },

  async remove(req: Request, res: Response) {
    await purchaseOrdersService.deleteDraft(requireId(req));
    res.status(204).send();
  },
};
