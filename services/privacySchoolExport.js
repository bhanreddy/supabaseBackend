import sql from '../db.js';
import { privacyError, privacyId, privacyText } from './privacyConsentService.js';

const datasets = {
  students: 'id person_id admission_no admission_date category_id status_id village exit_date deleted_at',
  persons: 'id first_name middle_name last_name display_name dob gender_id nationality_code deleted_at',
  parents: 'id person_id occupation deleted_at',
  person_contacts: 'id person_id contact_type contact_value is_primary is_emergency deleted_at',
  student_parents: 'id student_id parent_id relationship_id is_primary_contact is_legal_guardian valid_from valid_to deleted_at',
  staff: 'id person_id staff_code designation_id joining_date status_id deleted_at',
  academic_years: 'id code start_date end_date deleted_at',
  classes: 'id name code sort_order deleted_at',
  sections: 'id name code deleted_at',
  class_sections: 'id class_id section_id academic_year_id class_teacher_id deleted_at',
  student_enrollments: 'id student_id academic_year_id class_section_id roll_number start_date end_date status deleted_at',
  subjects: 'id name name_te code deleted_at',
  exams: 'id name name_te academic_year_id exam_type start_date end_date status deleted_at',
  exam_subjects: 'id exam_id subject_id class_id exam_date max_marks passing_marks deleted_at',
  daily_attendance: 'id student_enrollment_id attendance_date status morning_status afternoon_status remarks deleted_at',
  marks: 'id exam_subject_id student_enrollment_id marks_obtained consolidated_marks_obtained participation_marks written_work_marks project_work_marks slip_test_marks is_absent remarks remarks_te',
  fee_types: 'id name name_te code is_recurring is_optional deleted_at',
  fee_structures: 'id academic_year_id class_id fee_type_id section_id amount due_date frequency deleted_at',
  student_fees: 'id student_id fee_structure_id amount_due amount_paid discount status due_date period_month period_year deleted_at',
  fee_transactions: 'id student_fee_id amount payment_method paid_at refund_of receipt_group',
  receipts: 'id student_id receipt_no total_amount issued_at fee_type payment_type',
  student_documents: 'id student_id document_type title status created_at updated_at',
};

const recordLimit = 250_000;

export async function createSchoolExport({ schoolId, actorId, input }, db = sql) {
  const reference = privacyText(input.authorizationReference, 'School authorization reference');
  const [grant] = await db`
    INSERT INTO public.privacy_school_exports (school_id, requester_id, authorization_reference)
    VALUES (${schoolId}, ${actorId}, ${reference})
    RETURNING id, expires_at
  `;
  return {
    exportId: grant.id, expiresAt: grant.expires_at,
    downloadUrl: `/api/v1/privacy/admin/exports/${grant.id}/download`,
  };
}

export async function downloadSchoolExport({ schoolId, actorId, exportId }, db = sql) {
  const id = privacyId(exportId, 'Export');
  return db.begin('isolation level repeatable read', async (tx) => {
    const [grant] = await tx`
      SELECT id FROM public.privacy_school_exports
      WHERE school_id = ${schoolId} AND id = ${id} AND requester_id = ${actorId} AND expires_at > now()
      FOR UPDATE
    `;
    if (!grant) throw privacyError(404, 'School export not found or expired');
    const [school] = await tx`SELECT id, code, name FROM public.schools WHERE id = ${schoolId}`;
    const data = {};
    const dataDictionary = {};
    let remaining = recordLimit;
    for (const [table, fields] of Object.entries(datasets)) {
      const columns = fields.split(' ');
      const rows = await tx`
        SELECT ${tx(columns)} FROM ${tx('public')}.${tx(table)}
        WHERE school_id = ${schoolId}
        ORDER BY id
        LIMIT ${remaining + 1}
      `;
      remaining -= rows.length;
      if (remaining < 0) {
        throw privacyError(413, 'Use the school-assisted export process for this volume of records');
      }
      data[table] = rows;
      dataDictionary[table] = { primaryKey: 'id', fields: columns, count: rows.length };
    }
    const [totals] = await tx`
      SELECT count(*)::int AS receipt_count, coalesce(sum(total_amount), 0)::text AS receipt_total_inr
      FROM public.receipts WHERE school_id = ${schoolId}
    `;
    await tx`
      UPDATE public.privacy_school_exports SET last_downloaded_at = clock_timestamp()
      WHERE school_id = ${schoolId} AND id = ${id} AND requester_id = ${actorId}
    `;
    return {
      formatVersion: 'schoolims-core-records-1',
      school,
      generatedAt: new Date().toISOString(),
      dataDictionary,
      totals,
      coverage: 'Core student, guardian, staff, academic, attendance, and fee records. Document entries contain metadata. Use the school-assisted process for attachment files and other modules.',
      data,
    };
  });
}
