import type { Request, Response } from "express";
import { CreateJournalEntryBody, ListJournalEntriesQueryParams } from "@workspace/api-zod";
import { isCalendarDate } from "@workspace/shared";
import { journalEntriesService } from "../services/journalEntries.service";
import { requireIdParam } from "../lib/httpParams";
import { BadRequestError } from "../lib/errors";

/** Contract batch 4: the declared body constraint is the enforced one. */
function parseOr400<T>(result: { success: true; data: T } | { success: false; error: { issues: { path: (string | number)[]; message: string }[] } }): T {
  if (result.success) return result.data;
  throw new BadRequestError(result.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
}

export const journalEntriesController = {
  /**
   * 🔴 19C #4 (B1): the query is parsed with the GENERATED schema, so every bound the spec declares is the one enforced
   * (status and source enums, the date pattern, a page of 1–200). Two the spec cannot say are checked here: a page
   * number is a whole number, and a date is a real day (`isCalendarDate`, the one definition — 2026-02-30 has the shape
   * and names no day). Anything else is a 400 in both languages, never a silent "no filter".
   */
  async list(req: Request, res: Response) {
    const parsed = ListJournalEntriesQueryParams.safeParse(req.query);
    const q = parsed.success ? parsed.data : null;
    const badDate = q && [q.date_from, q.date_to].find((d) => d !== undefined && !isCalendarDate(d));
    if (!q || !Number.isInteger(q.limit) || !Number.isInteger(q.offset) || badDate !== undefined) {
      const why = !parsed.success
        ? parsed.error.issues.map((i) => `${i.path.join(".") || "query"}: ${i.message}`).join("; ")
        : badDate !== undefined ? `${badDate} is not a real day` : "limit and offset must be whole numbers";
      throw new BadRequestError(
        `The journal-entry list query is not valid (${why}).`,
        "معايير قائمة القيود غير صالحة: الحالة والمصدر من القيم المعروفة، والتاريخ يوم حقيقي بصيغة YYYY-MM-DD، والصفحة عدد صحيح من 1 إلى 200.",
      );
    }
    res.json(
      await journalEntriesService.list({
        status: q.status,
        sourceType: q.source,
        dateFrom: q.date_from,
        dateTo: q.date_to,
        limit: q.limit,
        offset: q.offset,
      }),
    );
  },
  async get(req: Request, res: Response) {
    res.json(await journalEntriesService.getById(requireIdParam(req)));
  },
  async create(req: Request, res: Response) {
    const out = await journalEntriesService.create(parseOr400(CreateJournalEntryBody.safeParse(req.body)), req.session?.userId ?? null);
    res.status(201).json(out);
  },
  async approve(req: Request, res: Response) {
    res.json(await journalEntriesService.approve(requireIdParam(req), req.session?.userId ?? null));
  },
  async post(req: Request, res: Response) {
    res.json(await journalEntriesService.post(requireIdParam(req), req.session?.userId ?? null));
  },
  async reject(req: Request, res: Response) {
    await journalEntriesService.reject(requireIdParam(req), req.session?.userId ?? null);
    res.status(204).send();
  },
  async reverse(req: Request, res: Response) {
    res.json(await journalEntriesService.reverse(requireIdParam(req), req.body ?? {}));
  },
  async remove(req: Request, res: Response) {
    await journalEntriesService.deleteDraft(requireIdParam(req));
    res.status(204).send();
  },
};
