export const CO_RENTING_MATCH_WEIGHTS = {
  state: 15,
  location: 25,
  budget: 25,
  gender: 10,
  moveIn: 10,
  religion: 5,
  occupation: 5,
  smoking: 3,
  pets: 2,
} as const;

export interface CoRentingMatchable {
  state?: string | null;
  preferredLocations?: string[] | null;
  budgetMin?: number | null;
  budgetMax?: number | null;
  gender?: string | null;
  expectedMoveInDate?: string | null;
  religion?: string | null;
  occupation?: string | null;
  smokingHabit?: string | null;
  allowsPets?: boolean | null;
}

export interface CoRentingMatchBreakdown {
  state: number;
  location: number;
  budget: number;
  gender: number;
  moveIn: number;
  religion: number;
  occupation: number;
  smoking: number;
  pets: number;
}

type Criterion = keyof CoRentingMatchBreakdown;

function label(value?: string | null): string | null {
  const normalized = (value ?? '').trim().toLowerCase();
  return normalized || null;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function numberOrNull(value?: number | string | null): number | null {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function stateScore(a: CoRentingMatchable, b: CoRentingMatchable): number | null {
  const aState = label(a.state);
  const bState = label(b.state);
  if (!aState || !bState) return null;
  return aState === bState ? 1 : 0;
}

function locationScore(a: CoRentingMatchable, b: CoRentingMatchable): number | null {
  const aLocations = (a.preferredLocations ?? []).map(label).filter((x): x is string => Boolean(x));
  const bLocations = (b.preferredLocations ?? []).map(label).filter((x): x is string => Boolean(x));
  if (!aLocations.length || !bLocations.length) return null;
  const aSet = new Set(aLocations);
  return bLocations.some((location) => aSet.has(location)) ? 1 : 0;
}

function budgetScore(a: CoRentingMatchable, b: CoRentingMatchable): number | null {
  const aMin = numberOrNull(a.budgetMin);
  const aMax = numberOrNull(a.budgetMax);
  const bMin = numberOrNull(b.budgetMin);
  const bMax = numberOrNull(b.budgetMax);
  if (aMin == null || aMax == null || bMin == null || bMax == null) return null;

  const smallerRange = Math.min(aMax - aMin, bMax - bMin);
  if (smallerRange <= 0) return aMin === bMin ? 1 : 0;
  const overlap = Math.max(0, Math.min(aMax, bMax) - Math.max(aMin, bMin));
  return Math.min(1, overlap / smallerRange);
}

function genderScore(a: CoRentingMatchable, b: CoRentingMatchable): number | null {
  const aGender = label(a.gender);
  const bGender = label(b.gender);
  if (!aGender || !bGender) return null;
  if (aGender === 'no_preference' || bGender === 'no_preference') return 1;
  return aGender === bGender ? 1 : 0;
}

function moveInScore(a: CoRentingMatchable, b: CoRentingMatchable): number | null {
  if (!a.expectedMoveInDate || !b.expectedMoveInDate) return null;
  const aTime = new Date(a.expectedMoveInDate).getTime();
  const bTime = new Date(b.expectedMoveInDate).getTime();
  if (!Number.isFinite(aTime) || !Number.isFinite(bTime)) return null;

  const diffDays = Math.abs(aTime - bTime) / 86_400_000;
  if (diffDays > 60) return 0;
  return Math.min(1, Math.max(0, (60 - diffDays) / (60 - 7)));
}

function religionScore(a: CoRentingMatchable, b: CoRentingMatchable): number | null {
  const aReligion = label(a.religion);
  const bReligion = label(b.religion);
  if (!aReligion || !bReligion) return null;
  return aReligion === bReligion ? 1 : 0;
}

function occupationScore(a: CoRentingMatchable, b: CoRentingMatchable): number | null {
  const aOccupation = label(a.occupation);
  const bOccupation = label(b.occupation);
  if (!aOccupation || !bOccupation) return null;
  return aOccupation === bOccupation ? 1 : 0;
}

function smokingScore(a: CoRentingMatchable, b: CoRentingMatchable): number | null {
  const aSmoking = label(a.smokingHabit);
  const bSmoking = label(b.smokingHabit);
  if (!aSmoking || !bSmoking) return null;
  if (aSmoking === bSmoking) return 1;
  if (
    (aSmoking === 'non_smoker' && bSmoking === 'occasional_smoker') ||
    (aSmoking === 'occasional_smoker' && bSmoking === 'non_smoker')
  ) {
    return 0.5;
  }
  return 0;
}

function petsScore(a: CoRentingMatchable, b: CoRentingMatchable): number | null {
  if (a.allowsPets == null || b.allowsPets == null) return null;
  return a.allowsPets === b.allowsPets ? 1 : 0;
}

const CRITERIA: Record<Criterion, (a: CoRentingMatchable, b: CoRentingMatchable) => number | null> = {
  state: stateScore,
  location: locationScore,
  budget: budgetScore,
  gender: genderScore,
  moveIn: moveInScore,
  religion: religionScore,
  occupation: occupationScore,
  smoking: smokingScore,
  pets: petsScore,
};

export function toCoRentingMatchable(row: Record<string, unknown>): CoRentingMatchable {
  return {
    state: (row.state as string | null | undefined) ?? null,
    preferredLocations: (row.preferred_locations as string[] | null | undefined) ?? null,
    budgetMin: numberOrNull(row.budget_min as number | string | null | undefined),
    budgetMax: numberOrNull(row.budget_max as number | string | null | undefined),
    gender: (row.gender as string | null | undefined) ?? null,
    expectedMoveInDate: (row.expected_move_in_date as string | null | undefined) ?? null,
    religion: (row.religion as string | null | undefined) ?? null,
    occupation: (row.occupation as string | null | undefined) ?? null,
    smokingHabit: (row.smoking_habit as string | null | undefined) ?? null,
    allowsPets: (row.allows_pets as boolean | null | undefined) ?? null,
  };
}

export function scoreCoRenter(
  viewer: CoRentingMatchable,
  candidate: CoRentingMatchable,
): { score: number; breakdown: CoRentingMatchBreakdown } {
  const ratios = {} as Record<Criterion, number | null>;
  let availableWeight = 0;

  for (const criterion of Object.keys(CRITERIA) as Criterion[]) {
    const ratio = CRITERIA[criterion](viewer, candidate);
    ratios[criterion] = ratio;
    if (ratio !== null) availableWeight += CO_RENTING_MATCH_WEIGHTS[criterion];
  }

  const breakdown = {} as CoRentingMatchBreakdown;
  for (const criterion of Object.keys(CRITERIA) as Criterion[]) {
    const ratio = ratios[criterion];
    breakdown[criterion] =
      ratio === null || availableWeight === 0
        ? 0
        : round((CO_RENTING_MATCH_WEIGHTS[criterion] * ratio * 100) / availableWeight);
  }

  const score = round(
    (Object.values(breakdown) as number[]).reduce((sum, value) => sum + value, 0),
  );

  return { score, breakdown };
}
