import type { Request, Response } from "express";
import {
  ListTransactionsQueryParams,
  CreateTransactionBody,
  GetTransactionParams,
  UpdateTransactionParams,
  UpdateTransactionBody,
  DeleteTransactionParams,
  UploadTransactionsBody,
  SettleTransactionBody,
} from "@workspace/api-zod";
import { BadRequestError } from "../lib/errors";
import { parseListQuery } from "../lib/listQuery";
import { transactionsService } from "../services/transactions.service";
import { isIntegerId } from "../lib/inputGuards";

export const transactionsController = {
  /**
   * 🔴 19C B1 (B4): parsed with `parseListQuery`, so `is_manually_overridden=false` is the rows nobody overrode (the
   * generated coercion read "false" as true), and a page or category id must be a whole number.
   */
  async list(req: Request, res: Response) {
    const p = parseListQuery(ListTransactionsQueryParams, req.query, {
      list: "transaction list", listAr: "قائمة المعاملات", integers: ["category_id", "limit", "offset"], booleans: ["is_manually_overridden"],
    });
    res.json(
      await transactionsService.list({
        categoryId: p.category_id,
        isManuallyOverridden: p.is_manually_overridden,
        type: p.type,
        search: p.search,
        limit: p.limit,
        offset: p.offset,
      }),
    );
  },

  async pendingReview(_req: Request, res: Response) {
    res.json(await transactionsService.pendingReview());
  },

  /**
   * 🔴 The TRUE pending totals. The review page's row list is capped at 200
   * because it feeds a screen; any count taken from it saturates, and the
   * bulk-accept button was labelled with exactly that capped number while the
   * endpoint it calls acts on every safe pending row and posts them to the
   * ledger. A label must state the blast radius of the act it triggers.
   */
  async pendingReviewCounts(_req: Request, res: Response) {
    const counts = await transactionsService.pendingReviewCounts();
    res.json({ ...counts, ready: counts.total - counts.needsAttention });
  },

  async acceptPending(req: Request, res: Response) {
    const ids = Array.isArray(req.body?.ids)
      ? (req.body.ids as unknown[]).map(Number).filter((n) => isIntegerId(n))
      : undefined;
    res.json(await transactionsService.acceptPending(ids));
  },

  async settle(req: Request, res: Response) {
    const id = Number(req.params.id);
    if (!isIntegerId(id)) throw new BadRequestError("Invalid id");
    const body = SettleTransactionBody.safeParse(req.body ?? {});
    if (!body.success) throw new BadRequestError(body.error.message);
    res.json(
      await transactionsService.settle(id, body.data, req.session?.userId ?? null),
    );
  },

  async upload(req: Request, res: Response) {
    const body = UploadTransactionsBody.safeParse(req.body);
    if (!body.success) throw new BadRequestError(body.error.message);
    res.json(await transactionsService.upload(body.data, req.session?.userId ?? null));
  },

  async create(req: Request, res: Response) {
    const body = CreateTransactionBody.safeParse(req.body);
    if (!body.success) throw new BadRequestError(body.error.message);
    res.status(201).json(await transactionsService.create(body.data));
  },

  async get(req: Request, res: Response) {
    const params = GetTransactionParams.safeParse({ id: Number(req.params.id) });
    if (!params.success) throw new BadRequestError("Invalid id");
    res.json(await transactionsService.getById(params.data.id));
  },

  async update(req: Request, res: Response) {
    const idParsed = UpdateTransactionParams.safeParse({ id: Number(req.params.id) });
    if (!idParsed.success) throw new BadRequestError("Invalid id");
    const body = UpdateTransactionBody.safeParse(req.body);
    if (!body.success) throw new BadRequestError(body.error.message);
    res.json(await transactionsService.update(idParsed.data.id, body.data));
  },

  async remove(req: Request, res: Response) {
    const params = DeleteTransactionParams.safeParse({ id: Number(req.params.id) });
    if (!params.success) throw new BadRequestError("Invalid id");
    await transactionsService.remove(params.data.id);
    res.status(204).send();
  },
};
