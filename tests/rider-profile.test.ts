import { describe, expect, it } from 'vitest';
import { app, setupTestApp, profileFill } from './helpers.js';
import { beforeAll, afterAll } from 'vitest';
import { ageFromDob, isStudentAge, DEFAULT_AGE_CONFIG } from '../src/modules/auth/age.js';

setupTestApp();

// This file exercises the onboarding gate itself, so logins must NOT get an auto-filled profile.
beforeAll(() => { profileFill.on = false; });
afterAll(() => { profileFill.on = true; });

async function login(phone = '9876500001') {
  const r = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/request', payload: { phone, app: 'customer' } });
  const code = r.json().data.debugCode as string;
  const v = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/verify', payload: { phone, app: 'customer', code } });
  return v.json().data as { accessToken: string; isNewUser: boolean };
}

const patch = (token: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'PATCH', url: '/api/v1/rider/profile', headers: { authorization: `Bearer ${token}` }, payload });

function dobYearsAgo(years: number, extraDays = 0) {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - years);
  d.setUTCDate(d.getUTCDate() - extraDays);
  return d.toISOString().slice(0, 10);
}

describe('age helpers', () => {
  it('computes whole years around the birthday (IST)', () => {
    const now = new Date('2026-06-15T10:00:00Z');
    expect(ageFromDob(new Date('2009-06-15T00:00:00Z'), now)).toBe(17);
    expect(ageFromDob(new Date('2009-06-16T00:00:00Z'), now)).toBe(16);
    expect(isStudentAge(21, DEFAULT_AGE_CONFIG)).toBe(true);
    expect(isStudentAge(22, DEFAULT_AGE_CONFIG)).toBe(false);
  });
});

describe('rider profile', () => {
  it('flags a fresh account as new and accepts a valid profile, then locks DOB', async () => {
    const { accessToken, isNewUser } = await login();
    expect(isNewUser).toBe(true);
    const ok = await patch(accessToken, { name: 'Asha Rao', gender: 'female', dob: dobYearsAgo(19, 3) });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toMatchObject({ gender: 'female', dobLocked: true, profileComplete: true, isStudentEligible: false, studentStatus: 'none' });

    const change = await patch(accessToken, { dob: dobYearsAgo(25) });
    expect(change.statusCode).toBe(400);
    expect(change.json().error.message).toBe('Date of birth can only be updated via Support.');

    const me = await app.inject({ method: 'GET', url: '/api/v1/rider/me', headers: { authorization: `Bearer ${accessToken}` } });
    expect(me.json().data.isStudentEligible).toBe(false);
  });

  it('rejects under-age sign-ups and leaves DOB unlocked', async () => {
    const { accessToken } = await login('9876500002');
    const res = await patch(accessToken, { name: 'Kid', gender: 'male', dob: dobYearsAgo(16) });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe('You must be 17 or older to create a Prila account.');
    const retry = await patch(accessToken, { dob: dobYearsAgo(18) });
    expect(retry.statusCode).toBe(200);
  });

  it('adults over the student window are not student-eligible', async () => {
    const { accessToken } = await login('9876500003');
    const res = await patch(accessToken, { name: 'Ravi K', gender: 'male', dob: dobYearsAgo(30) });
    expect(res.json().data.isStudentEligible).toBe(false);
  });
});

describe('onboarding gate', () => {
  const book = (token: string) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/rides',
      headers: { authorization: `Bearer ${token}` },
      payload: { quoteId: 'quote-not-real', idempotencyKey: 'idem-key-0001', paymentMethod: 'cash' },
    });
  const me = (token: string) =>
    app.inject({ method: 'GET', url: '/api/v1/rider/me', headers: { authorization: `Bearer ${token}` } });

  it('a fresh OTP user is profileCompleted:false and cannot book until Basic Details are saved', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/request', payload: { phone: '9876500077', app: 'customer' } });
    const v = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/otp/verify',
      payload: { phone: '9876500077', app: 'customer', code: r.json().data.debugCode },
    });
    const data = v.json().data as { accessToken: string; isNewUser: boolean; profileCompleted: boolean };
    expect(data).toMatchObject({ isNewUser: true, profileCompleted: false });
    expect((await me(data.accessToken)).json().data.profileCompleted).toBe(false);

    const blocked = await book(data.accessToken);
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe('PROFILE_INCOMPLETE');

    // A name alone is not enough.
    await patch(data.accessToken, { name: 'Asha Rao' });
    expect((await book(data.accessToken)).json().error.code).toBe('PROFILE_INCOMPLETE');

    const saved = await patch(data.accessToken, { name: 'Asha Rao', gender: 'female', dob: dobYearsAgo(20) });
    expect(saved.json().data.profileCompleted).toBe(true);
    expect((await me(data.accessToken)).json().data.profileCompleted).toBe(true);

    // Past the gate now: the (fake) quote is what gets rejected.
    const after = await book(data.accessToken);
    expect(after.json().error.code).toBe('QUOTE_INVALID');
  });
});
