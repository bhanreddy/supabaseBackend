import { z } from 'zod';

export const AssetLinkSchema = z.object({
  assetId: z.uuid(), revision: z.number().int().positive(), checksum: z.string().regex(/^[a-f0-9]{64}$/),
  role: z.enum(['student', 'teacher']), placement: z.enum(['below_question', 'above_question', 'option', 'subpart']),
  order: z.number().int().min(0).max(100), alt: z.string().trim().min(1).max(4000),
  printWidthMm: z.number().positive().max(180), printHeightMm: z.number().positive().max(240),
  optionId: z.string().max(50).optional(), subpartId: z.string().max(50).optional(), panel: z.string().max(50).optional(),
  pairId:z.string().min(1).max(200).optional(),
}).strict();
export const BaseSchema = z.object({ revision: z.number().int().nonnegative(), checksum: z.string().regex(/^[a-f0-9]{64}$/).nullable() }).strict();
export const DestinationSchema = z.object({ chapterId: z.uuid(), versionId: z.uuid(), language: z.string().min(2).max(32) }).strict();
export const PedagogicalSchema = z.enum(['MCQ', 'VSA', 'SA', 'LA']);
export const BankQuerySchema = z.object({
  chapterId: z.uuid().optional(), versionId: z.uuid().optional(), productId: z.uuid().optional(),
  board: z.string().max(200).default(''), grade: z.string().max(32).default(''), subject: z.string().max(100).default(''),
  language: z.string().max(32).default(''), pedagogicalType: PedagogicalSchema.optional(),
  difficulty: z.enum(['easy','medium','hard']).optional(), bloom: z.enum(['remember','understand','apply','analyze','evaluate','create']).optional(),
  state: z.enum(['draft','changes_requested','reviewed','approved']).optional(), visual: z.enum(['yes','no']).optional(),
  search: z.string().max(200).default(''), offset: z.coerce.number().int().min(0).max(10000).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(30),
}).strict();
export function validateBankSemantics(document) {
  const meta = document.metadata?.bank;
  if (!meta) return;
  PedagogicalSchema.parse(meta.pedagogicalType);
  const expected = { MCQ:'mcq', VSA:'short_answer', SA:'short_answer', LA:'long_answer' }[meta.pedagogicalType];
  if (document.type !== expected) throw Object.assign(new Error('Pedagogical format does not match response type'), { statusCode:422, code:'QUESTION_FORMAT_INVALID' });
  const rubric = z.object({ criteria:z.array(z.object({criterion:z.string().min(1),marks:z.number().positive()}).strict()).min(1),
    partial_credit:z.string(), accepted_alternatives:z.array(z.string()), marking_mode:z.enum(['teacher','single_correct_option']) }).strict().parse(meta.rubric);
  if (Math.abs(rubric.criteria.reduce((sum,c)=>sum+c.marks,0)-document.marks)>0.001 || document.marks<=0)
    throw Object.assign(new Error('Rubric criterion marks must total question marks'), {statusCode:422,code:'RUBRIC_TOTAL_INVALID'});
  if (document.type==='mcq' && (meta.optionIds?.length!==document.options.length || new Set(meta.optionIds).size!==meta.optionIds.length))
    throw Object.assign(new Error('Preserve one distinct original ID for each option'), {statusCode:422,code:'OPTION_IDS_INVALID'});
  const assets=document.assets||[];
  for(const a of assets){
    if(a.placement==='option'&&(!a.optionId||!meta.optionIds?.includes(a.optionId)))throw Object.assign(new Error('Choose an existing option ID for an option figure'),{statusCode:422,code:'ASSET_OPTION_INVALID'});
    if(a.placement==='subpart')throw Object.assign(new Error('This question format has no structured subparts; place the figure below the question and preserve its panel label'),{statusCode:422,code:'ASSET_SUBPART_UNSUPPORTED'});
  }
  if ((meta.requiredStudentAssets||[]).some(id=>!assets.some(a=>a.role==='student'&&meta.assetIdentity?.[`${a.assetId}:${a.revision}`]===id)))
    throw Object.assign(new Error('Required student figure is missing from this revision'),{statusCode:422,code:'MANDATORY_IMAGE_MISSING'});
}
