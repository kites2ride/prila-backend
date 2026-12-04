import { AppError } from '../../lib/errors.js';
import { istToday } from '../auth/age.js';

/**
 * Pilot KYC document catalog: what each document needs (sides, typed fields, hint) and the
 * default list per vehicle. The admin "App config → kycDocumentsByVehicle" can still choose which
 * documents each vehicle needs and which are required, but only from ids defined here.
 */

export type FieldDef = {
  key: string;
  label: string;
  type: 'text' | 'date' | 'year';
  required: boolean;
  /** Short example shown under the input. */
  hint?: string;
};

export type DocDef = {
  id: string;
  label: string;
  required: boolean;
  /** 1 = single photo, 2 = front and back. */
  sides: 1 | 2;
  /** Camera framing: `selfie` uses the front camera. */
  camera: 'document' | 'selfie' | 'vehicle';
  /** Two short lines shown inside the camera overlay. */
  hint: string;
  fields: FieldDef[];
};

type CatalogEntry = Omit<DocDef, 'required'>;

const DOC_HINT = 'Original document only, no photocopies • Lay flat in good light, all 4 corners visible, no glare';

export const CATALOG: Record<string, CatalogEntry> = {
  selfie: {
    id: 'selfie',
    label: 'Profile photo',
    sides: 1,
    camera: 'selfie',
    hint: 'Face the camera in good light • No sunglasses, helmet or mask. Customers see this photo.',
    fields: [],
  },
  dl: {
    id: 'dl',
    label: 'Driving licence',
    sides: 2,
    camera: 'document',
    hint: DOC_HINT,
    fields: [
      { key: 'number', label: 'Licence number', type: 'text', required: true, hint: 'e.g. TS09 20110012345' },
      { key: 'expiry', label: 'Expiry date', type: 'date', required: true },
    ],
  },
  rc: {
    id: 'rc',
    label: 'Vehicle RC',
    sides: 2,
    camera: 'document',
    hint: DOC_HINT,
    fields: [
      { key: 'vehicleNumber', label: 'Number plate', type: 'text', required: true, hint: 'e.g. TS03AB1234' },
      { key: 'model', label: 'Brand / model', type: 'text', required: true, hint: 'e.g. Honda Activa' },
      { key: 'manufacturingYear', label: 'Manufacturing year', type: 'year', required: true },
    ],
  },
  vehicle_photo: {
    id: 'vehicle_photo',
    label: 'Vehicle photo',
    sides: 1,
    camera: 'vehicle',
    hint: 'Show the whole vehicle with the number plate readable • Same vehicle you will drive',
    fields: [],
  },
  insurance: {
    id: 'insurance',
    label: 'Vehicle insurance',
    sides: 1,
    camera: 'document',
    hint: DOC_HINT,
    fields: [{ key: 'expiry', label: 'Policy expiry date', type: 'date', required: true }],
  },
  aadhaar: {
    id: 'aadhaar',
    label: 'Aadhaar',
    sides: 2,
    camera: 'document',
    hint: 'You may upload a Masked Aadhaar (first 8 digits hidden) • ' + DOC_HINT,
    fields: [{ key: 'last4', label: 'Last 4 digits of Aadhaar', type: 'text', required: true, hint: '4 digits only' }],
  },
  pan: {
    id: 'pan',
    label: 'PAN card',
    sides: 1,
    camera: 'document',
    hint: DOC_HINT,
    fields: [{ key: 'last4', label: 'Last 4 characters of PAN', type: 'text', required: true, hint: 'e.g. 234F' }],
  },
  permit: {
    id: 'permit',
    label: 'Commercial permit',
    sides: 1,
    camera: 'document',
    hint: DOC_HINT,
    fields: [{ key: 'expiry', label: 'Permit expiry date', type: 'date', required: true }],
  },
};

const entry = (id: string, required = true): DocDef => ({ ...CATALOG[id]!, required });

const BIKE = [entry('selfie'), entry('dl'), entry('rc'), entry('vehicle_photo'), entry('insurance'), entry('aadhaar'), entry('pan', false)];
const COMMERCIAL = [...BIKE, entry('permit')];

/** Physical vehicles a pilot can sign up with. `parcel` is a customer service served by bike pilots, not a vehicle. */
export const PILOT_VEHICLES = ['bike', 'auto', 'logistics'] as const;

export const DEFAULT_DOCS: Record<string, DocDef[]> = {
  bike: BIKE,
  auto: COMMERCIAL,
  logistics: COMMERCIAL,
};

/**
 * Admin-configured list when it only uses known document ids (label and required are honoured);
 * otherwise (nothing configured, or an old config with legacy ids like `id` / `bank`) the defaults.
 */
export function resolveDocs(
  vehicleType: string,
  configured: Array<{ id: string; label?: string; required?: boolean }> | undefined,
): DocDef[] {
  const fallback = DEFAULT_DOCS[vehicleType === 'parcel' ? 'bike' : vehicleType] ?? []; // legacy parcel pilots = bike docs
  if (!configured?.length || configured.some((c) => !CATALOG[c.id])) return fallback;
  return configured.map((c) => ({ ...CATALOG[c.id]!, label: c.label?.trim() || CATALOG[c.id]!.label, required: c.required !== false }));
}

/**
 * What each vehicle REALLY requires (exactly what the pilot app shows): the admin list when it only uses
 * catalog ids, otherwise the defaults. Used for the admin screen and bootstrap, so a stale stored list
 * (old ids like `id` / `bank`) can never make admin and pilot app disagree.
 */
export function effectiveDocsByVehicle(
  configured: Record<string, Array<{ id: string; label?: string; required?: boolean }>> | undefined,
): Record<string, Array<{ id: string; label: string; required: boolean; sides: 1 | 2 }>> {
  return Object.fromEntries(
    PILOT_VEHICLES.map((v) => [
      v,
      resolveDocs(v, configured?.[v]).map((d) => ({ id: d.id, label: d.label, required: d.required, sides: d.sides })),
    ]),
  );
}

/* ───────────────────────── typed-field validation ───────────────────────── */

const DL_NO = /^[A-Z]{2}\d{2}\d{4,11}$/; // state code + RTO + year/serial, spaces and dashes removed
const VEHICLE_NO = /^([A-Z]{2}\d{1,2}[A-Z]{0,3}\d{1,4}|\d{2}BH\d{4}[A-Z]{1,2})$/;

export const normalizeVehicleNumber = (raw: string) => raw.toUpperCase().replace(/[^A-Z0-9]/g, '');

function bad(msg: string): never {
  throw new AppError('VALIDATION_ERROR', msg, 400);
}

function futureDate(label: string, raw: unknown): string {
  const v = typeof raw === 'string' ? raw.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) bad(`${label}: enter a valid date`);
  const d = new Date(`${v}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) bad(`${label}: enter a valid date`);
  const [y, m, day] = istToday();
  if (d.getTime() < Date.UTC(y, m - 1, day)) bad(`${label}: this document has expired. Upload a valid one`);
  if (d.getUTCFullYear() > y + 60) bad(`${label}: enter a valid date`);
  return v;
}

/**
 * Returns the cleaned meta to store. Unknown keys are dropped, so nothing the client adds
 * (for example a full Aadhaar number) can be persisted.
 */
export function validateMeta(docId: string, raw: Record<string, unknown> | undefined): Record<string, string> {
  const def = CATALOG[docId];
  if (!def) bad(`Unknown document ${docId}`);
  const src = raw ?? {};
  const out: Record<string, string> = {};
  for (const f of def.fields) {
    const val = src[f.key];
    const text = typeof val === 'string' || typeof val === 'number' ? String(val).trim() : '';
    if (!text) {
      if (f.required) bad(`${def.label}: ${f.label} is required`);
      continue;
    }
    out[f.key] = text;
  }

  switch (docId) {
    case 'dl': {
      const n = out.number!.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!DL_NO.test(n)) bad('Driving licence: enter the number as printed, e.g. TS09 20110012345');
      out.number = n;
      out.expiry = futureDate('Driving licence expiry', out.expiry);
      break;
    }
    case 'rc': {
      const plate = normalizeVehicleNumber(out.vehicleNumber!);
      if (!VEHICLE_NO.test(plate)) bad('Vehicle RC: enter the number plate as on the RC, e.g. TS03AB1234');
      out.vehicleNumber = plate;
      if (out.model!.length < 2 || out.model!.length > 60) bad('Vehicle RC: enter the brand and model');
      const year = Number(out.manufacturingYear);
      const thisYear = istToday()[0];
      if (!Number.isInteger(year) || year < 1990 || year > thisYear + 1) bad('Vehicle RC: enter a valid manufacturing year');
      out.manufacturingYear = String(year);
      break;
    }
    case 'insurance':
      out.expiry = futureDate('Insurance expiry', out.expiry);
      break;
    case 'permit':
      out.expiry = futureDate('Permit expiry', out.expiry);
      break;
    case 'aadhaar':
      // Last 4 digits only. A pasted full number is refused instead of silently truncated.
      if (!/^\d{4}$/.test(out.last4!)) bad('Aadhaar: enter only the last 4 digits');
      break;
    case 'pan': {
      const l = out.last4?.toUpperCase();
      if (l !== undefined) {
        if (!/^[A-Z0-9]{4}$/.test(l)) bad('PAN: enter only the last 4 characters');
        out.last4 = l;
      }
      break;
    }
    default:
      break;
  }
  return out;
}
