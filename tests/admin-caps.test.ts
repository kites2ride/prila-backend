import { describe, expect, it } from 'vitest';
import { AdminAuditLog, City, CommissionRule } from '../src/modules/app/model.js';
import {
  COMMISSION_FIXED_MAX_PAISE,
  COMMISSION_PERCENTAGE_MAX_BPS,
  COMMISSION_SUBSCRIPTION_MAX_PAISE,
} from '../src/modules/admin/schemas.js';
import { Coupon } from '../src/modules/coupons/model.js';
import {
  COUPON_FLAT_MAX_PAISE,
  COUPON_MAX_DISCOUNT_MAX_PAISE,
  COUPON_MIN_FARE_MAX_PAISE,
  couponTermErrors,
} from '../src/modules/coupons/schemas.js';
import { ensureDefaultCoupons } from '../src/modules/coupons/service.js';
import { app, setupTestApp } from './helpers.js';

setupTestApp();

const admin = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: object) =>
  app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${app.jwt.sign({ sub: 'ops@prila.local', typ: 'admin' }, { expiresIn: '1h' })}` },
    payload,
  });
const create = (body: object) => admin('POST', '/admin/coupons', { code: 'CAPTEST', title: 'Cap', ...body });
const patch = (id: unknown, body: object) => admin('PATCH', `/admin/coupons/${String(id)}`, body);
const flat = (discountValue: number, over: object = {}) => ({ discountType: 'flat', discountValue, ...over });
const pct = (discountValue: number, maxDiscountPaise: number, over: object = {}) => ({ discountType: 'percentage', discountValue, maxDiscountPaise, ...over });

describe('coupon limits', () => {
  it('create: refuses terms above a limit, accepts the limit itself', async () => {
    const over = [
      flat(COUPON_FLAT_MAX_PAISE + 100),
      pct(101, 5000),
      pct(50, COUPON_MAX_DISCOUNT_MAX_PAISE + 100),
      flat(1000, { minFarePaise: COUPON_MIN_FARE_MAX_PAISE + 100 }),
    ];
    for (const body of over) {
      const res = await create(body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
    expect(await Coupon.countDocuments({})).toBe(0);
    expect((await create({ ...flat(COUPON_FLAT_MAX_PAISE, { minFarePaise: COUPON_MIN_FARE_MAX_PAISE }) })).statusCode).toBe(200);
    expect((await create({ code: 'CAPPCT', ...pct(100, COUPON_MAX_DISCOUNT_MAX_PAISE) })).statusCode).toBe(200);
  });

  it('patch: the merged coupon is checked when type and value arrive separately', async () => {
    const id = (await create(flat(3000))).json().data.id as string;
    const cases: object[] = [
      { discountValue: COUPON_FLAT_MAX_PAISE + 100 }, // value alone
      { discountValue: 3050 }, // paise on a flat coupon, type not sent
      { discountType: 'percentage', maxDiscountPaise: 5000 }, // the stored 3000 would become 3000 %
      { maxDiscountPaise: COUPON_MAX_DISCOUNT_MAX_PAISE + 100 },
      { minFarePaise: COUPON_MIN_FARE_MAX_PAISE + 100 },
    ];
    for (const body of cases) expect((await patch(id, body)).statusCode, JSON.stringify(body)).toBe(400);
    expect(await Coupon.findById(id).lean()).toMatchObject({ discountType: 'flat', discountValue: 3000, minFarePaise: 0 });

    expect((await patch(id, pct(20, 5000))).statusCode).toBe(200);
    const pct500 = await patch(id, { discountValue: 500 });
    expect(pct500.statusCode).toBe(400);
    expect(pct500.json().error.details).toEqual([expect.objectContaining({ path: 'discountValue' })]);
    expect((await patch(id, { discountType: 'flat' })).statusCode).toBe(400); // 20 % would become 20 paise
  });

  it('an old coupon above the limits can be renamed, paused and lowered, but not raised', async () => {
    const old = await Coupon.create({ code: 'OLDBIG', title: 'Old', discountType: 'flat', discountValue: 200_000 });
    // The panel re-sends every field on Save.
    expect((await patch(old._id, flat(200_000, { title: 'Renamed', minFarePaise: 0 }))).statusCode).toBe(200);
    expect((await patch(old._id, { discountValue: 210_000 })).statusCode).toBe(400);
    expect((await patch(old._id, { discountValue: 10_000 })).statusCode).toBe(200);
    expect((await patch(old._id, { discountValue: 200_000 })).statusCode).toBe(400);

    const cap = await Coupon.create({ code: 'OLDCAP', title: 'Old', discountType: 'percentage', discountValue: 20, maxDiscountPaise: 100_000 });
    expect((await patch(cap._id, { discountValue: 10 })).statusCode).toBe(200);
    expect((await patch(cap._id, { discountValue: 90 })).statusCode).toBe(400); // would grow under the old, too high cap
    const paused = await admin('PATCH', `/admin/coupons/${String(cap._id)}/toggle`, { isActive: false });
    expect(paused.json().data).toMatchObject({ isActive: false });
    expect((await patch(cap._id, { maxDiscountPaise: 5000, discountValue: 90 })).statusCode).toBe(200);
  });

  it('the default coupons pass the limits', async () => {
    await ensureDefaultCoupons();
    const all = await Coupon.find({ isSystemDefault: true }).lean();
    expect(all).toHaveLength(2);
    for (const c of all) expect(couponTermErrors(c as never)).toEqual([]);
  });

  it('audit: create keeps the full terms, update the before / after of what really changed', async () => {
    const id = (await create(pct(20, 5000, { minFarePaise: 3000 }))).json().data.id as string;
    // title is re-sent unchanged; maxTotalUses goes from "none" to 100
    await patch(id, { title: 'Cap', discountValue: 30, maxDiscountPaise: 8000, maxTotalUses: 100 });
    const items = (await admin('GET', '/admin/audit')).json().data.items as Array<Record<string, unknown>>;
    expect(items.find((a) => a.action === 'coupon.create')).toMatchObject({
      actor: 'ops@prila.local',
      key: 'coupon:CAPTEST',
      after: { code: 'CAPTEST', discountType: 'percentage', discountValue: 20, maxDiscountPaise: 5000, minFarePaise: 3000 },
    });
    const update = items.find((a) => a.action === 'coupon.update')!;
    expect(update.key).toBe('coupon:CAPTEST');
    expect(update.before).toEqual({ discountValue: 20, maxDiscountPaise: 5000, maxTotalUses: null });
    expect(update.after).toEqual({ discountValue: 30, maxDiscountPaise: 8000, maxTotalUses: 100 });
  });
});

describe('commission limits', () => {
  it('refuses a value above the limit of its mode and keeps the stored rule', async () => {
    const cityId = String((await City.findOne())!._id);
    const put = (mode: string, value: number) => admin('PUT', '/admin/commission', { cityId, serviceType: 'all', mode, value });
    for (const [mode, max] of [
      ['percentage', COMMISSION_PERCENTAGE_MAX_BPS],
      ['fixed', COMMISSION_FIXED_MAX_PAISE],
      ['subscription', COMMISSION_SUBSCRIPTION_MAX_PAISE],
    ] as const) {
      const over = await put(mode, max + 1);
      expect(over.statusCode, mode).toBe(400);
      expect(over.json().error.details).toEqual([expect.objectContaining({ path: 'value' })]);
      expect((await put(mode, max)).statusCode, mode).toBe(200);
    }
    expect((await put('percentage', 10_000)).statusCode).toBe(400); // 100 %: the pilot would earn nothing
    expect((await CommissionRule.findOne({ cityId, mode: 'percentage' }).lean())!.value).toBe(COMMISSION_PERCENTAGE_MAX_BPS);
    expect((await put('percentage', 1500)).statusCode).toBe(200); // the seeded 15 %
  });
});
