import { z } from 'zod';
import { youtubeVideoId } from './sourceLinks.js';
export const TokenSchema = z.string().regex(/^qr_[A-Za-z0-9_-]{43}$/);
const ids = z.array(z.uuid()).max(100).default([]);
export const PolicySchema = z.object({
    roles: z.array(z.enum(['student', 'parent', 'teacher', 'staff', 'admin', 'principal'])).max(6).default([]),
    schoolIds: z.array(z.number().int().positive()).max(100).default([]),
    classIds: ids, gradeLevels: z.array(z.string().regex(/^(NURSERY|LKG|UKG|GRADE_(?:[1-9]|1[0-2]))$/)).max(15).default([]),
    academicYearIds: ids, curriculumVersionIds: ids,
}).strict().default({});
export const StyleSchema = z.object({ variant: z.enum(['square', 'soft-rounded', 'premium-frame', 'minimal']).default('square'), accent: z.enum(['graphite', 'burgundy', 'blue', 'violet']).default('burgundy') }).strict().default({});
export const SourceSchema = z.discriminatedUnion('provider', [
    z.object({ provider: z.literal('youtube'), videoId: z.string().regex(/^[A-Za-z0-9_-]{11}$/) }).strict(),
    z.object({ provider: z.literal('nexsyrus_cdn'), storageKey: z.string().min(1).max(500), playbackMode: z.literal('mp4') }).strict(),
    z.object({ provider: z.literal('external_secure'), assetId: z.string().regex(/^[A-Za-z0-9_/-]{1,200}$/), playbackMode: z.enum(['mp4', 'hls']) }).strict(),
    z.object({ provider: z.literal('hls'), assetId: z.string().regex(/^[A-Za-z0-9_/-]{1,200}$/), playbackMode: z.literal('hls') }).strict(),
]);
// Stored references keep their canonical schema; older clients using videoId
// still work. Link inputs become the same identity, including tracking links.
export const SourceInputSchema = z.union([SourceSchema, z.object({ provider: z.literal('youtube'), url: z.string().trim().min(1).max(2048) }).strict().transform((source, ctx) => {
    try { return { provider: 'youtube', videoId: youtubeVideoId(source.url) }; }
    catch (error) { ctx.addIssue({ code: 'custom', path: ['url'], message: error.message }); return z.NEVER; }
})]);
export const CreateMediaSchema = z.object({ title: z.string().trim().min(1).max(250), description: z.string().trim().max(2000).default(''), internalName: z.string().trim().min(1).max(150), language: z.string().regex(/^[a-z]{2}(?:-[A-Z]{2})?$/).default('en'), tags: z.array(z.string().trim().min(1).max(50)).max(30).default([]), durationSeconds: z.number().int().positive().max(86400).optional(), lessonIds: z.array(z.uuid()).max(100).default([]), source: SourceInputSchema }).strict();
export const ReplaceSourceSchema = z.object({ source: SourceInputSchema, durationSeconds:z.number().int().positive().max(86400).optional(), reason: z.string().trim().min(1).max(2000), expectedVersion: z.number().int().positive() }).strict();
export const CreateQrSchema = z.object({ displayCode: z.string().regex(/^[A-Z0-9][A-Z0-9-]{2,79}$/), policy: PolicySchema, style: StyleSchema }).strict();
export const QrChangeSchema = z.object({ reason: z.string().trim().min(1).max(2000), policy: PolicySchema.optional() }).strict();
export const ResolveSchema = z.object({ token: TokenSchema, platform: z.enum(['android', 'ios', 'web']), appVersion: z.string().max(40), scanContext: z.enum(['camera', 'deep-link']).default('camera') }).strict();
export const ProgressSchema = z.object({ eventId: z.uuid(), event: z.enum(['media_opened', 'playback_started', 'playback_paused', 'playback_resumed', 'playback_seeked', 'playback_completed', 'playback_failed', 'progress']), positionSeconds: z.number().finite().min(0).max(86400), watchedSeconds: z.number().finite().min(0).max(86400) }).strict();
export const ListSchema = z.object({ search: z.string().trim().max(150).default(''), after: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }).strict();
export const fail = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });
export function assertPolicy(policy, context) {
    const p = PolicySchema.parse(policy);
    if (!context.userId || !context.schoolId)
        throw fail(401, 'AUTH_REQUIRED', 'Sign in to SIMS to open this resource.');
    const overlaps = (required, actual) => !required.length || required.some(value => actual.includes(value));
    const scopedAudience = !context.enrollments || (!p.classIds.length && !p.gradeLevels.length && !p.academicYearIds.length) || context.enrollments.some(e => overlaps(p.classIds, [e.class_id]) && overlaps(p.gradeLevels, [e.code]) && overlaps(p.academicYearIds, [e.academic_year_id]));
    if (!scopedAudience || !overlaps(p.roles, context.roles || []) || !overlaps(p.schoolIds, [context.schoolId]) || !overlaps(p.classIds, context.classIds || []) || !overlaps(p.gradeLevels, context.gradeLevels || []) || !overlaps(p.academicYearIds, context.academicYearIds || []) || !overlaps(p.curriculumVersionIds, context.curriculumVersionIds || []))
        throw fail(403, 'NO_ACCESS', "This resource isn't available for your account.");
}
