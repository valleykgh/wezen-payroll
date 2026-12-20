export type WorkerPool = 'RELATED' | 'WEZEN';
export type AvailabilityCriteria = {
  startDate: string;
  endDate: string;
  role: string;
  shiftTypes: string[];
  q?: string;
};
export type AvailableWorker = {
  id: string;
  firstName: string | null;
  lastName: string | null;
  email: string;
  role: string;
  city: string | null;
  state: string | null;
  hasWorkedHere: boolean;
  isApprovedHere: boolean;
  availableDateCount: number;
  availabilities: Array<{ id: string; date: string; shiftType: string; note: string | null }>;
};
export type AvailabilityResult = {
  data: AvailableWorker[];
  meta: { pool: WorkerPool; canExpand: boolean; relatedWorkerCount: number; expansionDeclined: boolean };
};
export type AvailabilityQuery = (sql: string, ...params: unknown[]) => Promise<AvailableWorker[]>;

export function parseWorkerPool(value: unknown): WorkerPool | null {
  if (value === undefined || value === 'RELATED') return 'RELATED';
  return value === 'WEZEN' ? 'WEZEN' : null;
}

// Name search is deliberately applied AFTER choosing the pool: a name filter
// must not hide familiar workers and unlock access to the wider pool.
export function selectWorkerPool(rows: AvailableWorker[], requested: WorkerPool, q = ''): AvailabilityResult {
  const related = rows.filter((worker) => worker.hasWorkedHere || worker.isApprovedHere);
  const pool: WorkerPool = requested === 'WEZEN' && related.length === 0 ? 'WEZEN' : 'RELATED';
  const candidates = pool === 'RELATED' ? related : rows.filter((worker) => !worker.hasWorkedHere && !worker.isApprovedHere);
  const search = q.trim().toLocaleLowerCase();
  return {
    data: candidates.filter((worker) => !search || `${worker.firstName || ''} ${worker.lastName || ''} ${worker.email}`.toLocaleLowerCase().includes(search)),
    meta: { pool, canExpand: related.length === 0, relatedWorkerCount: related.length, expansionDeclined: requested === 'WEZEN' && pool !== 'WEZEN' },
  };
}

export async function findFacilityAvailability(query: AvailabilityQuery, facilityId: string, criteria: AvailabilityCriteria, requested: WorkerPool): Promise<AvailabilityResult> {
  const rows = await query(`
    SELECT p.id, u."firstName", u."lastName", u.email, p.role, p.city, p.state,
      EXISTS (
        SELECT 1 FROM "ShiftRequest" history
        JOIN "Shift" worked ON worked.id = history."shiftId"
        WHERE history."professionalId" = p.id AND worked."facilityId" = $4
          AND history.status::text = 'APPROVED'
          AND worked.status::text = 'COMPLETED' AND worked.date::date < CURRENT_DATE
      ) AS "hasWorkedHere",
      EXISTS (
        SELECT 1 FROM "ShiftRequest" approval
        JOIN "Shift" approved ON approved.id = approval."shiftId"
        WHERE approval."professionalId" = p.id AND approved."facilityId" = $4
          AND approval.status::text IN ('APPROVED', 'CANCELLATION_REQUESTED')
          AND approved.status::text <> 'CANCELLED'
      ) AS "isApprovedHere",
      COUNT(DISTINCT wa.date)::int AS "availableDateCount",
      json_agg(json_build_object('id', wa.id, 'date', to_char(wa.date, 'YYYY-MM-DD'),
        'shiftType', wa."shiftType", 'note', wa.note) ORDER BY wa.date, wa."shiftType") AS availabilities
    FROM "WorkerAvailability" wa
    JOIN "ProfessionalProfile" p ON p.id = wa."professionalId"
    JOIN "User" u ON u.id = p."userId"
    WHERE wa.date >= $1::date AND wa.date <= $2::date
      AND wa."shiftType"::text = ANY($3::text[]) AND p.role::text = $5
      AND p."approvedByWezen" = true AND u."isActive" = true AND u."isSystemUser" = false
      AND NOT EXISTS (
        SELECT 1 FROM "FacilityDnr" blocked
        WHERE blocked."facilityId" = $4 AND blocked."professionalId" = p.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM "ShiftInvitation" invitation JOIN "Shift" invited ON invited.id = invitation."shiftId"
        WHERE invitation."professionalId" = p.id AND invitation."facilityId" = $4 AND invited."facilityId" = $4
          AND invited.date::date = wa.date::date AND invited."shiftType"::text = wa."shiftType"::text
          AND invited.status::text <> 'CANCELLED' AND invitation.status IN ('SENT', 'ACCEPTED', 'DECLINED')
      )
      AND NOT EXISTS (
        SELECT 1 FROM "ShiftRequest" request JOIN "Shift" booked ON booked.id = request."shiftId"
        WHERE request."professionalId" = p.id AND booked.date::date = wa.date::date
          AND booked."shiftType"::text = wa."shiftType"::text AND booked.status::text <> 'CANCELLED'
          AND (request.status::text IN ('APPROVED', 'CANCELLATION_REQUESTED')
            OR (booked."facilityId" = $4 AND request.status::text IN ('REQUESTED', 'UNDER_REVIEW')))
      )
    GROUP BY p.id, u."firstName", u."lastName", u.email, p.role, p.city, p.state
    ORDER BY u."lastName" NULLS LAST, u."firstName" NULLS LAST, u.email
  `, criteria.startDate, criteria.endDate, criteria.shiftTypes, facilityId, criteria.role);
  return selectWorkerPool(rows, requested, criteria.q);
}

// Validate the whole selection before any shifts are created. An arbitrary ID
// or a stale wider-pool result cannot bypass the search policy.
export function validateAvailabilitySelection(result: AvailabilityResult, requested: WorkerPool, professionalIds: string[], availabilityIds: string[]) {
  if (result.meta.pool !== requested) return 'Familiar workers are now available. Search again before inviting other workers.';
  const workerIds = new Set(result.data.map((worker) => worker.id));
  const slotIds = new Set(result.data.flatMap((worker) => worker.availabilities.map((slot) => slot.id)));
  if (professionalIds.some((id) => !workerIds.has(id)) || availabilityIds.some((id) => !slotIds.has(id))) {
    return 'Some selected workers or availability slots are no longer eligible. Search again.';
  }
  return null;
}

export function validAvailabilityCriteria(criteria: AvailabilityCriteria) {
  const validDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(`${value}T12:00:00Z`))
    && new Date(`${value}T12:00:00Z`).toISOString().slice(0, 10) === value;
  if (!validDate(criteria.startDate) || !validDate(criteria.endDate)) return false;
  const span = (Date.parse(criteria.endDate) - Date.parse(criteria.startDate)) / 86400000;
  return span >= 0 && span < 366 && ['CNA', 'LVN', 'RN'].includes(criteria.role)
    && criteria.shiftTypes.length > 0 && criteria.shiftTypes.every((type) => ['AM', 'PM', 'NOC'].includes(type));
}
