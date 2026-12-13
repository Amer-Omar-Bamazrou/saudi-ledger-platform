import type { Request, Response } from "express";
import { CreateVendorBody, ListVendorPickerQueryParams, ListVendorsQueryParams, MatchVendorBody, UpdateVendorBody } from "@workspace/api-zod";
import { parseListQuery } from "../lib/listQuery";
import { peekPermissions } from "../lib/rbac";
import { fieldAccess } from "../lib/fieldClasses/access";
import { vendorsService } from "../services/vendors.service";
import { requireIdParam } from "../lib/httpParams";
import { BadRequestError } from "../lib/errors";

export const vendorsController = {
  /** 19B S2b (v4 D9 (a)): a picker's rows — id, name, Arabic name and VAT number only. */
  async picker(req: Request, res: Response) {
    // 🔴 19C B1 (B4): parsed with `parseListQuery`, so `is_active=false` is the inactive suppliers (the generated
    // coercion read it as true)
    const { is_active, ...rest } = parseListQuery(ListVendorPickerQueryParams, req.query, {
      list: "supplier picker", listAr: "قائمة اختيار الموردين", integers: ["limit", "offset"], booleans: ["is_active"],
    });
    res.json(await vendorsService.picker({ ...rest, isActive: is_active }));
  },
  /** 19B S2b: the reader role's read level and write ability for each supplier field (never a value). */
  fieldAccess(req: Request, res: Response) {
    res.json(fieldAccess("vendors", req.tenant!.role, peekPermissions()));
  },
  /**
   * 🔴 19C B1 (#52/#53): the query is parsed with the GENERATED schema (`parseListQuery`), so every bound the spec
   * declares is the one enforced — the search's length, the residency, sort and direction enums, a page of 1–200 — plus
   * whole numbers, and `is_active` read as written (the generated coercion would read "false" as true).
   */
  async list(req: Request, res: Response) {
    const q = parseListQuery(ListVendorsQueryParams, req.query, {
      list: "supplier list", listAr: "قائمة الموردين", integers: ["limit", "offset"], booleans: ["is_active"],
    });
    res.json(
      await vendorsService.list({
        search: q.search,
        isActive: q.is_active,
        residency: q.residency,
        sort: q.sort,
        dir: q.dir,
        limit: q.limit,
        offset: q.offset,
      }),
    );
  },

  async get(req: Request, res: Response) {
    res.json(await vendorsService.getById(requireIdParam(req)));
  },

  // 🔴 Contract batch 2: bodies validated against the GENERATED schemas — the
  // declared constraint is the enforced one.
  async match(req: Request, res: Response) {
    const body = MatchVendorBody.safeParse(req.body);
    if (!body.success) throw new BadRequestError(body.error.message);
    res.json(await vendorsService.match(body.data));
  },

  async create(req: Request, res: Response) {
    const body = CreateVendorBody.safeParse(req.body);
    if (!body.success) throw new BadRequestError(body.error.message);
    res.status(201).json(await vendorsService.create(body.data));
  },

  async update(req: Request, res: Response) {
    const body = UpdateVendorBody.safeParse(req.body);
    if (!body.success) throw new BadRequestError(body.error.message);
    res.json(await vendorsService.update(requireIdParam(req), body.data));
  },

  async remove(req: Request, res: Response) {
    await vendorsService.remove(requireIdParam(req));
    res.status(204).send();
  },
};
