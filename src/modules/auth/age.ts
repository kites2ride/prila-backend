/** Age helpers. Age is ALWAYS computed on the server from `dob` against the current IST calendar day. */

export type AgeConfig = { minSignupAge: number; studentMinAge: number; studentMaxAge: number };

export const DEFAULT_AGE_CONFIG: AgeConfig = { minSignupAge: 17, studentMinAge: 17, studentMaxAge: 21 };

/** Today's calendar date in Asia/Kolkata as [year, month(1-12), day]. */
export function istToday(now: Date = new Date()): [number, number, number] {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return [get('year'), get('month'), get('day')];
}

/**
 * Whole years between `dob` and today (IST). `dob` is stored as UTC midnight of the chosen calendar date,
 * so its UTC y/m/d are the birth date.
 */
export function ageFromDob(dob: Date | null | undefined, now: Date = new Date()): number | null {
  if (!dob || Number.isNaN(dob.getTime())) return null;
  const [ty, tm, td] = istToday(now);
  let age = ty - dob.getUTCFullYear();
  const beforeBirthday = tm < dob.getUTCMonth() + 1 || (tm === dob.getUTCMonth() + 1 && td < dob.getUTCDate());
  if (beforeBirthday) age -= 1;
  return age;
}

export function isStudentAge(age: number | null, cfg: AgeConfig): boolean {
  return age !== null && age >= cfg.studentMinAge && age <= cfg.studentMaxAge;
}

/**
 * Student coupons need an Admin-approved Student ID that has not expired (server clock).
 * DOB alone is no longer enough; MIN_SIGNUP_AGE still gates the account itself.
 */
export function isRiderEligibleForStudentCoupon(
  rider: { studentStatus?: string | null; studentVerifiedUntil?: Date | null } | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!rider) return false;
  return (
    rider.studentStatus === 'approved' &&
    !!rider.studentVerifiedUntil &&
    rider.studentVerifiedUntil.getTime() > now.getTime()
  );
}
