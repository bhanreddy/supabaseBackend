import { z } from 'zod';
const id=z.string().min(1).max(200);
const number=z.number().finite();
const record=z.record(z.string(),z.unknown());
export const BookDocumentSchema=z.object({
  bookSchemaVersion:z.literal(1), title:z.string().min(1).max(300), language:z.string().min(2).max(32),
  bookType:z.enum(['TEXTBOOK','WORKBOOK','TEACHER_GUIDE','PRACTICE_BOOK','ACTIVITY_BOOK','ASSESSMENT_BOOK','WORKSHEET_COLLECTION','STORY_BOOK','REFERENCE_BOOK']),
  edition:z.string().min(1).max(100), chapterIds:z.array(z.uuid()).min(1).max(500), settings:record,
}).strict().superRefine((value,ctx)=>{
  if(new Set(value.chapterIds).size!==value.chapterIds.length)ctx.addIssue({code:'custom',path:['chapterIds'],message:'Chapter IDs must be unique'});
});
const Transform=z.object({x:number,y:number,width:number.positive(),height:number.positive(),rotation:number,zIndex:number}).strict();
export const ChapterLayoutSchema=z.object({
  layoutSchemaVersion:z.literal(1), bookId:z.uuid(), chapterId:z.uuid(),
  pages:z.array(z.object({id,pageIndex:z.number().int().nonnegative(),displayNumber:z.string(),elementIds:z.array(id),settings:record}).strict()).min(1).max(500),
  elements:z.record(id,z.object({id,pageId:id,semanticBlockId:id.optional(),nativeContentId:id.optional(),transform:Transform,style:record,settings:record}).strict()),
  blockPresentation:z.record(id,record),
}).strict().superRefine((layout,ctx)=>{
  const pages=new Set(), indices=new Set(), placed=new Set();
  for(const page of layout.pages){
    if(pages.has(page.id)||indices.has(page.pageIndex))ctx.addIssue({code:'custom',path:['pages'],message:'Duplicate page identity or order'});
    pages.add(page.id);indices.add(page.pageIndex);
    for(const elementId of page.elementIds){
      const element=layout.elements[elementId];
      if(!element||element.pageId!==page.id||placed.has(elementId))ctx.addIssue({code:'custom',path:['pages'],message:`Invalid placement for ${elementId}`});
      placed.add(elementId);
    }
  }
  for(const [key,element] of Object.entries(layout.elements))if(key!==element.id||!placed.has(key))ctx.addIssue({code:'custom',path:['elements',key],message:'Element identity or page reference is invalid'});
});
export function parseArtifact(schema,value){
  const parsed=schema.safeParse(value);
  if(!parsed.success)throw Object.assign(new Error('Correct the book/layout validation errors before saving'),{statusCode:422,code:'INVALID_BOOK_LAYOUT',details:parsed.error.issues.map(i=>({path:i.path.join('.'),message:i.message}))});
  return parsed.data;
}
export function verifyLayoutContent(layout,document){
  for(const element of Object.values(layout.elements)){
    if(element.semanticBlockId&&!document.blocks[element.semanticBlockId])throw Object.assign(new Error(`Layout references missing block ${element.semanticBlockId}`),{statusCode:422,code:'INVALID_LAYOUT_REFERENCE'});
    if(element.nativeContentId&&!document.nativeContent?.[element.nativeContentId])throw Object.assign(new Error(`Layout references missing native content ${element.nativeContentId}`),{statusCode:422,code:'INVALID_LAYOUT_REFERENCE'});
  }
}
