import { describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { setupTestApp } from './helpers.js';
import { serializeRide } from '../src/modules/rides/service.js';

setupTestApp();

function fakeRide(status: string, extra: Record<string, unknown> = {}) {
  return {
    toObject: () => ({
      _id: new Types.ObjectId(),
      riderId: new Types.ObjectId(),
      pilotId: new Types.ObjectId(),
      status,
      fare: { cancellationFeePaise: 2000 },
      ...extra,
    }),
  } as never;
}

describe('serializeRide', () => {
  it('serializes the stored cancellation fee', () => {
    const r = serializeRide(fakeRide('cancelled_by_rider', { cancellationFeePaise: 2000 }));
    expect(r.cancellationFeePaise).toBe(2000);
    expect(serializeRide(fakeRide('cancelled_by_rider', { cancellationFeePaise: 0 })).cancellationFeePaise).toBe(0);
  });

  it('exposes pilotPhone only while the pilot is heading to / at pickup', () => {
    const phone = '+91 90000 00021';
    for (const s of ['pilot_assigned', 'pilot_arriving', 'pilot_arrived']) {
      expect(serializeRide(fakeRide(s), { pilotPhone: phone }).pilotPhone).toBe('9000000021');
    }
    for (const s of ['searching', 'in_progress', 'completed', 'paid', 'cancelled_by_rider', 'cancelled_by_pilot', 'no_pilot_found']) {
      expect(serializeRide(fakeRide(s), { pilotPhone: phone }).pilotPhone).toBeNull();
    }
  });

  it('omits pilotPhone when the caller does not opt in or no pilot is assigned', () => {
    expect(serializeRide(fakeRide('pilot_arriving')).pilotPhone).toBeNull();
    expect(serializeRide(fakeRide('pilot_arriving', { pilotId: null }), { pilotPhone: '9000000021' }).pilotPhone).toBeNull();
  });
});
