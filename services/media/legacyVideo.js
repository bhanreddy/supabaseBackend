import { sourceIdentity } from './providers.js';
import { youtubeVideoId } from './sourceLinks.js';
import { fail } from './contracts.js';

export function legacySource(url) {
  try {
    const videoId = /^[a-zA-Z0-9_-]{11}$/.test(url || '') ? url : youtubeVideoId(url);
    return { provider: 'youtube', videoId };
  } catch {
    throw fail(409, 'SOURCE_UNAVAILABLE', 'Choose a supported YouTube lesson.');
  }
}

// Lock the actual lesson before comparing the player source and counting a view.
// An old callback cannot increment a replacement lesson, even across devices.
export async function completeLesson(sql, { id, schoolId, classId, learnerId, videoId }) {
  if (!learnerId || !classId) return null;
  return sql.begin(async (tx) => {
    const [m] = await tx`SELECT m.id,m.content_url,m.view_count,
      to_regclass('public.lms_video_views') IS NOT NULL AS deduplicate FROM lms_materials m
      JOIN lms_courses c ON c.id=m.course_id AND c.school_id=m.school_id
      WHERE (to_jsonb(m)->>'access_policy') IS NULL AND m.id=${id} AND m.school_id=${schoolId} AND c.class_id=${classId}
        AND m.is_published AND c.is_published AND m.deleted_at IS NULL AND c.deleted_at IS NULL
      FOR UPDATE OF m`;
    if (!m) return null;
    const source = legacySource(m.content_url?.trim().replace(/^http:\/\//i, 'https://'));
    if (source.videoId !== videoId) return null;
    // LMS is also shipped independently on installations without the curriculum migrations.
    if (m.deduplicate) {
      const [first] = await tx`INSERT INTO lms_video_views(school_id,learner_id,material_id,source_identity)
      VALUES(${schoolId},${learnerId},${id},${sourceIdentity(source)}) ON CONFLICT DO NOTHING RETURNING learner_id`;
      if (!first) return { material_id: id, view_count: m.view_count };
    }
    const [row] = await tx`UPDATE lms_materials SET view_count=COALESCE(view_count,0)+1
      WHERE id=${id} AND school_id=${schoolId} RETURNING id AS material_id,view_count`;
    return row;
  });
}
