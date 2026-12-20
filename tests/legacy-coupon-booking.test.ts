import { describe, expect, it } from 'vitest';
import { ConfigSingleton } from '../src/modules/app/model.js';
import { CouponRule, LegacyCouponRedemption } from '../src/modules/coupons/model.js';
import { Ride } from '../src/modules/rides/model.js';
import { configCache } from '../src/lib/cache.js';
import { setupTestApp } from './helpers.js';
import { call, estimateAndBook, newRider, setFare, PICKUP, DROP } from './flow.js';
import { City } from '../src/modules/app/model.js';

setupTestApp();

async function couponsOn() {
  const doc = await ConfigSingleton.findOne({ key: 'app_config_customer' });
  const v = doc!.value as { flags?: object };
  await ConfigSingleton.updateOne({ key: 'app_config_customer' }, { $set: { value: { ...v, flags: { ...(v.flags ?? {}), coupons: true } } } });
  configCache.clear();
}

describe('legacy CouponRule limits are re-validated at booking', () => {
  it('two quotes generated up front: the second booking is rejected when the per-user limit is 1', async () => {
    await setFare();
    await couponsOn();
    await CouponRule.create({ code: 'ONCE500', title: 'Once', kind: 'manual', enabled: true, discountMode: 'fixed', discountValue: 500, perUserLimit: 1 });
    const rider = await newRider();
    const city = await City.findOne();
    const quote = async () => {
      const res = await call(rider.token, 'POST', '/rides/estimate', {
        serviceType: 'bike', pickup: PICKUP, drop: DROP, cityId: String(city!._id), couponCode: 'ONCE500',
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().data.fare.discountPaise).toBe(500);
      return res.json().data.quoteId as string;
    };
    const q1 = await quote();
    const q2 = await quote(); // both pass the estimate-time check: nothing is redeemed yet

    const first = await estimateAndBook(rider, { quoteId: q1 });
    expect(first.statusCode, first.body).toBe(200);
    expect(await LegacyCouponRedemption.countDocuments({ riderId: rider.id, couponCode: 'ONCE500' })).toBe(1);
    // free the rider's live-ride slot so the only thing left to stop booking #2 is the coupon limit
    await Ride.updateOne({ _id: first.json().data.id }, { $set: { status: 'cancelled_by_rider' } });

    const second = await estimateAndBook(rider, { quoteId: q2 });
    expect(second.statusCode).toBe(400);
    expect(second.json().error.code).toBe('COUPON_INVALID');
    expect(await LegacyCouponRedemption.countDocuments({ riderId: rider.id, couponCode: 'ONCE500' })).toBe(1);
    expect(await Ride.countDocuments({ riderId: rider.id })).toBe(1);
  });
});
