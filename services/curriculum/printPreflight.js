import {authoringError as fail} from './authoringReceipt.js';
/** Geometry checks use saved points, never browser zoom or CSS pixels. Font/PDF
 * verification is a separate export gate; these checks cannot prove shaping. */
export function validatePrintGeometry(book,layout,content){
  const {dimensions,margins,bleed}=book.settings;
  if(!dimensions||![dimensions.widthPt,dimensions.heightPt].every(n=>Number.isFinite(n)&&n>0&&n<=2000))throw fail(422,'PRINT_GEOMETRY_INVALID','Set finite page dimensions in points');
  for(const [name,group,keys] of [['margins',margins,['topPt','bottomPt','insidePt','outsidePt']],['bleed',bleed,['topPt','bottomPt','leftPt','rightPt']]]){
    if(!group||!keys.every(key=>Number.isFinite(group[key])&&group[key]>=0&&group[key]<=100))throw fail(422,'PRINT_GEOMETRY_INVALID',`Set valid ${name} in points`);
  }
  if(margins.insidePt+margins.outsidePt>=dimensions.widthPt||margins.topPt+margins.bottomPt>=dimensions.heightPt)throw fail(422,'PRINT_MARGINS_INVALID','Margins leave no usable content area');
  const numbers=new Set();
  for(const page of layout.pages){
    if(!page.displayNumber.trim()||numbers.has(page.displayNumber))throw fail(422,'PRINT_PAGE_NUMBER_INVALID','Pages require distinct visible numbers');numbers.add(page.displayNumber);
    if(page.settings.overflowWarning?.hasOverflow)throw fail(422,'PRINT_OVERFLOW','Resolve reported page overflow before approval');
  }
  for(const element of Object.values(layout.elements)){
    if(element.settings.hidden)continue;
    const t=element.transform,angle=t.rotation*Math.PI/180,w=Math.abs(Math.cos(angle)*t.width)+Math.abs(Math.sin(angle)*t.height),h=Math.abs(Math.sin(angle)*t.width)+Math.abs(Math.cos(angle)*t.height);
    const left=t.x+(t.width-w)/2,top=t.y+(t.height-h)/2;
    if(left< -bleed.leftPt-.5||top< -bleed.topPt-.5||left+w>dimensions.widthPt+bleed.rightPt+.5||top+h>dimensions.heightPt+bleed.bottomPt+.5)throw fail(422,'PRINT_OVERFLOW',`Element ${element.id} extends beyond the configured bleed boundary`);
    if(element.settings.isOverset||element.settings.metadata?.overflowWarning)throw fail(422,'PRINT_OVERFLOW',`Element ${element.id} has unresolved text overflow`);
    const native=element.nativeContentId?content.nativeContent?.[element.nativeContentId]?.content:null;
    if(['image','picture-frame','pictureFrame','ai-image','pixel-layer'].includes(element.settings.type)&&!native?.assetRef)throw fail(422,'PRINT_IMAGE_UNPINNED',`Image ${element.id} requires a verified immutable asset revision`);
    if(native?.assetRef&&element.settings.metadata?.dpiWarning)throw fail(422,'PRINT_IMAGE_RESOLUTION',`Image ${element.id} is below its required print resolution`);
  }
  return {geometryVerified:true,fontEmbeddingVerified:false};
}
