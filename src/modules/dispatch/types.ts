export type PilotDispatchStatus = 'idle' | 'offered' | 'on_ride';

export type PilotLiveState = {
  pilotId: string;
  lat: number;
  lng: number;
  cell: string;
  headingDeg?: number;
  speedMps?: number;
  accuracyM?: number;
  updatedAt: number;
  status: PilotDispatchStatus;
  offerRideId?: string;
  offerExpiresAt?: number;
  serviceTypes: string[];
  vehicleType?: string;
  cityId?: string;
  /** Set while the pilot is outside every service zone (shown to them in the app). */
  outsideAreaMessage?: string;
  gender?: string;
  shakthiOnlyMode?: boolean;
  shakthiAllowDaytimeParcels?: boolean;
  safetyPaused?: boolean;
  kycStatus?: string;
  online: boolean;
  /** Pilot's average rating and how many ratings it rests on (from the pilot document). */
  ratingAvg?: number;
  ratingCount?: number;
  /** Epoch ms since the pilot last became available (went online, offer released, trip ended). Longer idle ranks higher. */
  idleSince: number;
  flaggedMocked?: boolean;
  /** When eligibility (active, KYC approved, not paused, vehicle, gender...) was last read from Mongo. */
  profileCheckedAt?: number;
};

export type DispatchLogEntry = {
  at: string;
  event: string;
  cells?: string[];
  candidateCount?: number;
  pilotIds?: string[];
  note?: string;
  ms?: number;
};

export type Candidate = {
  pilotId: string;
  lat: number;
  lng: number;
  cell: string;
  distanceM: number;
  vehicleType?: string;
  /** Composite ranking score (lower is better). */
  score?: number;
};
