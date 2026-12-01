import test from 'node:test';
import assert from 'node:assert/strict';
import sql from '../db.js';
import sharp from 'sharp';

// Services
import ContentAssetService from '../services/content/contentAssetService.js';
import ContentUploadService from '../services/content/contentUploadService.js';
import ContentProcessingService from '../services/content/contentProcessingService.js';
import ContentStorageService from '../services/content/contentStorageService.js';
import ContentVariantService from '../services/content/contentVariantService.js';
import ContentBindingService from '../services/content/contentBindingService.js';
import ContentAuthorizationService from '../services/content/contentAuthorizationService.js';
import ContentDeliveryService from '../services/content/contentDeliveryService.js';
import ContentCacheService from '../services/content/contentCacheService.js';

const PILOT_SCHOOL_ID = 1;

test('SchoolIMS Content Asset Architecture: Production Verification Suite (school_id = 1)', async (t) => {
  let testStudentId = null;
  const createdAssetIds = [];
  const createdBindingIds = [];

  try {
    // ══════════════════════════════════════════════════════════════════
    // STEP 0: Resolve Real Student for Pilot School 1
    // ══════════════════════════════════════════════════════════════════
    const [studentRow] = await sql`
      SELECT id FROM public.students 
      WHERE school_id = ${PILOT_SCHOOL_ID} AND deleted_at IS NULL 
      LIMIT 1
    `;
    assert.ok(studentRow, 'Pilot school 1 must have at least one active student');
    testStudentId = studentRow.id;

    // Helper: Create sample 100x100 PNG buffer
    const samplePngBuffer = await sharp({
      create: {
        width: 100,
        height: 100,
        channels: 4,
        background: { r: 52, g: 152, b: 219, alpha: 1 }
      }
    }).png().toBuffer();

    // Helper: Create valid sample PDF buffer with 3 pages
    const samplePdfBuffer = Buffer.from(
      '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
      '2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>\nendobj\n' +
      '3 0 obj\n<< /Type /Page >>\nendobj\n4 0 obj\n<< /Type /Page >>\nendobj\n5 0 obj\n<< /Type /Page >>\nendobj\n' +
      'xref\n0 6\n0000000000 65535 f \ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n250\n%%EOF\n',
      'utf8'
    );

    // ══════════════════════════════════════════════════════════════════
    // TEST 1: Upload Session Initiation & Immutable Storage Key
    // ══════════════════════════════════════════════════════════════════
    let testImageAsset = null;
    await t.test('1. Upload Session Initiation & Storage Key Generation', async () => {
      const session = await ContentUploadService.initiateUploadSession({
        schoolId: PILOT_SCHOOL_ID,
        title: 'Fractions Visual Model',
        description: 'Diagram illustrating 3/4 fraction circle',
        assetType: 'IMAGE',
        originalFilename: 'fraction_circle_3_4.png',
        mimeType: 'image/png'
      });

      assert.ok(session.asset_id);
      assert.equal(session.version, 1);
      assert.equal(session.status, 'UPLOADING');
      assert.ok(session.upload_token);
      assert.ok(session.upload_url.includes(session.upload_token));

      // Storage key must follow: assets/{asset_id}/v1/original/{filename}
      const expectedPrefix = `assets/${session.asset_id}/v1/original/fraction_circle_3_4.png`;
      assert.equal(session.storage_key, expectedPrefix);

      // Verify token signature verification
      const verifyRes = ContentStorageService.verifyUploadToken(session.upload_token);
      assert.equal(verifyRes.valid, true);
      assert.equal(verifyRes.payload.assetId, session.asset_id);

      testImageAsset = await ContentAssetService.getAssetById({ assetId: session.asset_id });
      createdAssetIds.push(testImageAsset.id);
    });

    // ══════════════════════════════════════════════════════════════════
    // TEST 2: Magic Byte Signature Validation & Spoofing Defense
    // ══════════════════════════════════════════════════════════════════
    await t.test('2. Magic Byte Signature Validation & Extension Spoofing Defense', async () => {
      // Fake PDF: Text file pretending to be PDF
      const fakePdfBuffer = Buffer.from('This is a text file renamed to fake.pdf', 'utf8');

      const fakeAsset = await ContentAssetService.createAsset({
        schoolId: PILOT_SCHOOL_ID,
        title: 'Malicious Document',
        assetType: 'PDF',
        originalFilename: 'fake.pdf',
        mimeType: 'application/pdf'
      });
      createdAssetIds.push(fakeAsset.id);

      // Must reject fake PDF with INVALID_MIME_TYPE
      await assert.rejects(async () => {
        await ContentProcessingService.processUploadedAsset({
          schoolId: PILOT_SCHOOL_ID,
          assetId: fakeAsset.id,
          buffer: fakePdfBuffer
        });
      }, /PDF validation failed/);

      // Verify asset marked PROCESSING_FAILED
      const failedAsset = await ContentAssetService.getAssetById({ assetId: fakeAsset.id });
      assert.equal(failedAsset.status, 'PROCESSING_FAILED');
    });

    // ══════════════════════════════════════════════════════════════════
    // TEST 3: Image Processing & Multi-Variant WebP Generation
    // ══════════════════════════════════════════════════════════════════
    await t.test('3. Image Processing & High-Efficiency WebP Variant Generation', async () => {
      const processRes = await ContentProcessingService.processUploadedAsset({
        schoolId: PILOT_SCHOOL_ID,
        assetId: testImageAsset.id,
        buffer: samplePngBuffer
      });

      assert.equal(processRes.asset.status, 'READY');
      assert.equal(processRes.asset.width, 100);
      assert.equal(processRes.asset.height, 100);
      assert.ok(processRes.asset.checksum_sha256);

      // Check generated variants: ORIGINAL, THUMBNAIL, MOBILE, TABLET, DESKTOP
      const variantTypes = processRes.variants.map(v => v.variant_type);
      assert.ok(variantTypes.includes('ORIGINAL'));
      assert.ok(variantTypes.includes('THUMBNAIL'));
      assert.ok(variantTypes.includes('MOBILE'));
      assert.ok(variantTypes.includes('TABLET'));
      assert.ok(variantTypes.includes('DESKTOP'));

      // WebP format check
      const mobileVariant = processRes.variants.find(v => v.variant_type === 'MOBILE');
      assert.equal(mobileVariant.mime_type, 'image/webp');
      assert.equal(mobileVariant.format, 'webp');
    });

    // ══════════════════════════════════════════════════════════════════
    // TEST 4: PDF Processing, Page Count & Byte-Range Delivery
    // ══════════════════════════════════════════════════════════════════
    let testPdfAsset = null;
    await t.test('4. PDF Processing, Page Count Extraction & Range Requests', async () => {
      testPdfAsset = await ContentAssetService.createAsset({
        schoolId: PILOT_SCHOOL_ID,
        title: 'Fractions Student Textbook Chapter 4',
        assetType: 'PDF',
        originalFilename: 'math_ch4_fractions.pdf',
        mimeType: 'application/pdf'
      });
      createdAssetIds.push(testPdfAsset.id);

      const processRes = await ContentProcessingService.processUploadedAsset({
        schoolId: PILOT_SCHOOL_ID,
        assetId: testPdfAsset.id,
        buffer: samplePdfBuffer
      });

      assert.equal(processRes.asset.status, 'READY');
      assert.equal(processRes.asset.page_count, 3, 'Extracted page count must equal 3');

      // Publish PDF
      const publishedPdf = await ContentAssetService.publishAsset({
        schoolId: PILOT_SCHOOL_ID,
        assetId: testPdfAsset.id
      });
      assert.equal(publishedPdf.status, 'PUBLISHED');

      // Test Byte-Range read (Section 10)
      const rangeRes = await ContentStorageService.getObject({
        storageKey: publishedPdf.storage_key,
        range: 'bytes=0-49'
      });

      assert.equal(rangeRes.isPartial, true);
      assert.equal(rangeRes.contentLength, 50);
      assert.ok(rangeRes.contentRange.startsWith('bytes 0-49/'));
    });

    // ══════════════════════════════════════════════════════════════════
    // TEST 5: Immutable Versioning (Never Overwrite Published Assets)
    // ══════════════════════════════════════════════════════════════════
    await t.test('5. Immutable Versioning: Never Overwrite Published Assets', async () => {
      // Create new version v2 for testPdfAsset
      const v2Asset = await ContentAssetService.createNewVersion({
        schoolId: PILOT_SCHOOL_ID,
        assetId: testPdfAsset.id
      });

      assert.equal(v2Asset.version, 2);
      assert.equal(v2Asset.status, 'UPLOADING');
      assert.ok(v2Asset.storage_key.includes('/v2/original/'));

      // Original v1 object remains intact and unaltered
      const v1Key = ContentStorageService.buildStorageKey({
        assetId: testPdfAsset.id,
        version: 1,
        variantType: 'ORIGINAL',
        filename: testPdfAsset.original_filename
      });
      const v1Obj = await ContentStorageService.getObject({ storageKey: v1Key });
      assert.ok(v1Obj.totalSize > 0);
    });

    // ══════════════════════════════════════════════════════════════════
    // TEST 6: Worksheet & Answer Key Separation (Section 13, 21, 40)
    // ══════════════════════════════════════════════════════════════════
    let worksheetAsset = null;
    let answerKeyAsset = null;
    const testLessonId = '00000000-0000-0000-0000-000000000009';

    await t.test('6. Worksheet & Answer Key Separation and Student Access Blocking', async () => {
      // 1. Create Worksheet Asset
      worksheetAsset = await ContentAssetService.createAsset({
        schoolId: PILOT_SCHOOL_ID,
        title: 'Fractions Practice Worksheet #1',
        assetType: 'WORKSHEET',
        originalFilename: 'worksheet_01.pdf',
        mimeType: 'application/pdf'
      });
      createdAssetIds.push(worksheetAsset.id);
      await ContentProcessingService.processUploadedAsset({
        schoolId: PILOT_SCHOOL_ID,
        assetId: worksheetAsset.id,
        buffer: samplePdfBuffer
      });
      await ContentAssetService.publishAsset({ schoolId: PILOT_SCHOOL_ID, assetId: worksheetAsset.id });

      // 2. Create Answer Key Asset
      answerKeyAsset = await ContentAssetService.createAsset({
        schoolId: PILOT_SCHOOL_ID,
        title: 'Fractions Worksheet #1 Answer Key',
        assetType: 'ANSWER_KEY',
        originalFilename: 'worksheet_01_answers.pdf',
        mimeType: 'application/pdf'
      });
      createdAssetIds.push(answerKeyAsset.id);
      await ContentProcessingService.processUploadedAsset({
        schoolId: PILOT_SCHOOL_ID,
        assetId: answerKeyAsset.id,
        buffer: samplePdfBuffer
      });
      await ContentAssetService.publishAsset({ schoolId: PILOT_SCHOOL_ID, assetId: answerKeyAsset.id });

      // 3. Bind both to Lesson separately
      const b1 = await ContentBindingService.bindAsset({
        schoolId: PILOT_SCHOOL_ID,
        assetId: worksheetAsset.id,
        entityType: 'LESSON',
        entityId: testLessonId,
        purpose: 'WORKSHEET'
      });
      const b2 = await ContentBindingService.bindAsset({
        schoolId: PILOT_SCHOOL_ID,
        assetId: answerKeyAsset.id,
        entityType: 'LESSON',
        entityId: testLessonId,
        purpose: 'ANSWER_KEY'
      });
      createdBindingIds.push(b1.id, b2.id);

      // 4. Student queries bindings: Answer key MUST BE HIDDEN
      const studentBindings = await ContentBindingService.getEntityBindings({
        schoolId: PILOT_SCHOOL_ID,
        entityType: 'LESSON',
        entityId: testLessonId,
        userRole: 'student'
      });
      assert.equal(studentBindings.length, 1);
      assert.equal(studentBindings[0].purpose, 'WORKSHEET');

      // 5. Teacher queries bindings: Both worksheet & answer key visible
      const teacherBindings = await ContentBindingService.getEntityBindings({
        schoolId: PILOT_SCHOOL_ID,
        entityType: 'LESSON',
        entityId: testLessonId,
        userRole: 'teacher'
      });
      assert.equal(teacherBindings.length, 2);

      // 6. Direct student access attempt to Answer Key MUST BE DENIED
      const studentAccessCheck = await ContentAuthorizationService.canAccessAsset({
        schoolId: PILOT_SCHOOL_ID,
        assetId: answerKeyAsset.id,
        user: { school_id: PILOT_SCHOOL_ID, role: 'student', student_id: testStudentId }
      });
      assert.equal(studentAccessCheck.allowed, false);
      assert.equal(studentAccessCheck.code, 'ANSWER_KEY_RESTRICTED');

      // 7. Teacher direct access to Answer Key is GRANTED
      const teacherAccessCheck = await ContentAuthorizationService.canAccessAsset({
        schoolId: PILOT_SCHOOL_ID,
        assetId: answerKeyAsset.id,
        user: { school_id: PILOT_SCHOOL_ID, role: 'teacher' }
      });
      assert.equal(teacherAccessCheck.allowed, true);
    });

    // ══════════════════════════════════════════════════════════════════
    // TEST 7: Tenant Isolation & Global Asset Access (Section 41)
    // ══════════════════════════════════════════════════════════════════
    await t.test('7. Multi-Tenant Isolation: School 999 Rejected, Global Content Permitted', async () => {
      // 1. Cross-school user (School 999) cannot access School 1 private worksheet
      const crossTenantCheck = await ContentAuthorizationService.canAccessAsset({
        schoolId: PILOT_SCHOOL_ID,
        assetId: worksheetAsset.id,
        user: { school_id: 999, role: 'teacher' }
      });
      assert.equal(crossTenantCheck.allowed, false);
      assert.equal(crossTenantCheck.code, 'TENANT_ISOLATION_VIOLATION');

      // 2. Global curriculum asset (school_id = NULL) is accessible by School 1
      const globalAsset = await ContentAssetService.createAsset({
        schoolId: null, // Global
        title: 'NexSyrus Core Mathematics Standards Guide',
        assetType: 'PDF',
        originalFilename: 'nexsyrus_math_standards.pdf',
        mimeType: 'application/pdf',
        visibility: 'AUTHENTICATED'
      });
      createdAssetIds.push(globalAsset.id);
      await ContentProcessingService.processUploadedAsset({
        assetId: globalAsset.id,
        buffer: samplePdfBuffer
      });
      await ContentAssetService.publishAsset({ assetId: globalAsset.id });

      const globalAccess = await ContentAuthorizationService.canAccessAsset({
        schoolId: PILOT_SCHOOL_ID,
        assetId: globalAsset.id,
        user: { school_id: PILOT_SCHOOL_ID, role: 'teacher' }
      });
      assert.equal(globalAccess.allowed, true);
    });

    // ══════════════════════════════════════════════════════════════════
    // TEST 8: Intelligent Mobile Offline Prefetch Manifest (Section 31, 32)
    // ══════════════════════════════════════════════════════════════════
    await t.test('8. Intelligent Mobile Offline Prefetch Manifest & Quota Enforcement', async () => {
      // Bind worksheet to student class
      const [classRow] = await sql`SELECT id FROM public.classes WHERE school_id = ${PILOT_SCHOOL_ID} LIMIT 1`;
      const classId = classRow ? classRow.id : '00000000-0000-0000-0000-000000000010';

      const manifest = await ContentCacheService.generatePrefetchManifest({
        schoolId: PILOT_SCHOOL_ID,
        studentId: testStudentId,
        classId
      });

      assert.equal(manifest.student_id, testStudentId);
      assert.ok(manifest.total_bytes >= 0);
      assert.equal(manifest.quota_bytes, 1024 * 1024 * 1024); // 1 GB quota
      assert.ok(Array.isArray(manifest.items));
    });

  } finally {
    // Teardown test artifacts cleanly in reverse dependency order
    try {
      if (createdBindingIds.length > 0) {
        await sql`DELETE FROM public.content_asset_bindings WHERE id = ANY(${createdBindingIds})`;
      }
      if (createdAssetIds.length > 0) {
        await sql`DELETE FROM public.content_download_events WHERE asset_id = ANY(${createdAssetIds})`;
        await sql`DELETE FROM public.content_processing_jobs WHERE asset_id = ANY(${createdAssetIds})`;
        await sql`DELETE FROM public.content_asset_variants WHERE asset_id = ANY(${createdAssetIds})`;
        await sql`DELETE FROM public.content_access_rules WHERE asset_id = ANY(${createdAssetIds})`;
        await sql`DELETE FROM public.content_assets WHERE id = ANY(${createdAssetIds})`;
      }
    } catch (err) {
      console.error('Error during test teardown:', err);
    }
  }
});
