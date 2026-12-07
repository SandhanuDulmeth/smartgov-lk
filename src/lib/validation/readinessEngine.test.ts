import test from 'node:test';
import assert from 'node:assert/strict';
import {
  maskIdNumber,
  sanitizeUserText,
  validateUploadFile,
} from '../security/masking';
import {
  calculateReadinessAssessment,
  compareCrossDocumentConsistency,
  compareNicValues,
  evaluateNameMatch,
  filterApplicableRequirements,
} from './readinessEngine';
import { MOCK_SERVICES } from '../../data/mock/services';
import {
  INITIAL_APPLICATION_SESSIONS,
  SYNTHETIC_PASSPORT_DOCUMENTS,
} from '../../data/mock/seedData';
import { queryKnowledgeBaseSync } from '../rag/mockRagEngine';
import { generateAssistantResponse } from '../../features/assistant/mockAssistantService';

test('maskIdNumber hides middle characters of 12-digit and 10-char NICs', () => {
  assert.equal(maskIdNumber('199413502418'), '1994••••2418');
  assert.equal(maskIdNumber('941350241V'), '9413••••241V');
  assert.equal(maskIdNumber('1234'), '••••');
});

test('validateUploadFile accepts PDF/JPG/PNG under 10MB and rejects unsupported types', () => {
  assert.equal(
    validateUploadFile({ name: 'birth_cert.pdf', size: 50000, type: 'application/pdf' }).valid,
    true
  );
  assert.equal(
    validateUploadFile({ name: 'scan.exe', size: 50000, type: 'application/octet-stream' }).valid,
    false
  );
  assert.equal(
    validateUploadFile({ name: 'huge.png', size: 15 * 1024 * 1024, type: 'image/png' }).valid,
    false
  );
});

test('sanitizeUserText strips angle brackets and control chars', () => {
  assert.equal(sanitizeUserText('<script>alert(1)</script> Hello'), 'scriptalert(1)/script Hello');
});

test('filterApplicableRequirements applies verified passport conditions', () => {
  const passport = MOCK_SERVICES.find((s) => s.id === 'passport-new')!;
  const adultFirst = filterApplicableRequirements(passport.requirements, {
    scopeConfirmed: 'yes', marriedName: 'no', includeProfession: 'no',
  });
  const specialCase = filterApplicableRequirements(passport.requirements, {
    scopeConfirmed: 'yes', marriedName: 'yes', includeProfession: 'yes',
  });

  assert.equal(adultFirst.some((r) => r.id === 'req-passport-nic'), true);
  assert.equal(adultFirst.length, 4);
  assert.equal(specialCase.length, 6);
  assert.ok(specialCase.every((requirement) => requirement.sourceIds?.length));
  assert.ok(!specialCase.some((requirement) => /Grama Niladhari/.test(requirement.title)));
});

test('evaluateNameMatch flags initial-expansion differences for manual review rather than hard rejection', () => {
  const res = evaluateNameMatch('K. A. Nimal Perera', 'Kavinda Arachchige Nimal Perera');
  assert.equal(res.status, 'manual_review_required');

  const exact = evaluateNameMatch('Nimal Perera', 'Nimal Perera');
  assert.equal(exact.status, 'confirmed_match');

  const mismatch = evaluateNameMatch('Kamal Silva', 'Nimal Perera');
  assert.equal(mismatch.status, 'potential_mismatch');
});

test('compareNicValues matches legacy 9-digit V format to corresponding 12-digit NIC', () => {
  assert.equal(compareNicValues('941352418V', '199413502418'), true);
  assert.equal(compareNicValues('199413502418', '199413502418'), true);
  assert.equal(compareNicValues('199413502418', '199012304444'), false);
});

test('calculateReadinessAssessment enforces missing mandatory gate and detects cross-document name note', () => {
  const passport = MOCK_SERVICES.find((s) => s.id === 'passport-new')!;
  const session = { ...INITIAL_APPLICATION_SESSIONS[0], eligibilityAnswers: { scopeConfirmed: 'yes', marriedName: 'no', includeProfession: 'no' } };
  const report = calculateReadinessAssessment({
    reportId: 'test-report',
    session,
    service: passport,
    documents: SYNTHETIC_PASSPORT_DOCUMENTS.slice(0, 3).map((document) => {
      if (document.requirementId !== 'req-passport-form' || !document.analysis) return document;
      return { ...document, analysis: { ...document.analysis, extractedFields: [
        ...document.analysis.extractedFields, { key: 'applicantSignature', label: 'Signature', value: 'present', confidence: 1 },
      ] } };
    }),
  });

  assert.equal(report.mandatoryTotal, 4);
  assert.equal(report.mandatorySatisfied, 3);
  assert.equal(report.overallScore, 75);
  assert.notEqual(report.status, 'ready_for_preparation');
  assert.equal(report.missingRequirements.length, 1);
  assert.equal(
    report.consistencyIssues.some((c) => c.fieldKey === 'fullName' && c.status === 'manual_review_required'),
    true
  );
  // Ensure NIC is masked in consistency comparisons
  const nicIssue = report.consistencyIssues.find((c) => c.fieldKey === 'identificationNumber');
  assert.ok(nicIssue);
  assert.equal(nicIssue.comparedDocuments[0].extractedValue, '1994••••2418');
});

test('compareCrossDocumentConsistency detects DOB mismatch', () => {
  const modified = SYNTHETIC_PASSPORT_DOCUMENTS.map((doc, idx) =>
    idx === 1 && doc.analysis
      ? {
          ...doc,
          analysis: {
            ...doc.analysis,
            extractedFields: doc.analysis.extractedFields.map((f) =>
              f.key === 'dateOfBirth' ? { ...f, value: '1993-05-14' } : f
            ),
          },
        }
      : doc
  );
  const issues = compareCrossDocumentConsistency(modified);
  const dob = issues.find((i) => i.fieldKey === 'dateOfBirth');
  assert.equal(dob?.status, 'potential_mismatch');
});

test('RAG and assistant detect passport intent and provide sources', () => {
  const rag = queryKnowledgeBaseSync({ query: 'passport application form k35a', language: 'en' });
  assert.equal(rag.hasSufficientContext, true);
  assert.ok(rag.sources.length > 0);

  const msg = generateAssistantResponse({
    userInput: 'I need to get a passport. How do I do that?',
    language: 'en',
  });
  assert.equal(msg.detectedServiceId, 'passport-new');
  assert.equal(msg.structuredCard?.type, 'clarification');
  assert.ok(msg.sources?.every((source) => !source.id.includes('kb-dl')));
});

test('pending and empty mandatory sets cannot produce a ready status', () => {
  const service = MOCK_SERVICES[0];
  const session = { ...INITIAL_APPLICATION_SESSIONS[0], eligibilityAnswers: { scopeConfirmed: 'yes', marriedName: 'no', includeProfession: 'no' } };
  const documents = [{ ...SYNTHETIC_PASSPORT_DOCUMENTS[0], analysis: undefined, status: 'pending_review' as const }];
  for (const requirements of [[service.requirements[0]], []]) {
    const report = calculateReadinessAssessment({ service: { ...service, requirements }, session, documents, reportId: 'pending' });
    assert.equal(report.overallScore, 0);
    assert.notEqual(report.status, 'ready_for_preparation');
    assert.equal(report.pendingRequirements?.length, requirements.length);
  }
});

test('optional and non-applicable requirements do not reduce readiness', () => {
  const passport = MOCK_SERVICES[0];
  const session = { ...INITIAL_APPLICATION_SESSIONS[0], eligibilityAnswers: { scopeConfirmed: 'yes', marriedName: 'no', includeProfession: 'no' } };
  const mandatory = passport.requirements.find((item) => item.id === 'req-passport-birth-cert')!;
  const photo = passport.requirements.find((item) => item.id === 'req-passport-photo-slip')!;
  const conditional = passport.requirements.find((item) => item.id === 'req-passport-marriage')!;
  const documents = [SYNTHETIC_PASSPORT_DOCUMENTS[1]];
  const report = calculateReadinessAssessment({
    reportId: 'optional', session, documents,
    service: { ...passport, requirements: [mandatory, { ...photo, mandatory: false }, conditional] },
  });
  assert.equal(report.overallScore, 100);
  assert.equal(report.status, 'ready_for_preparation');
  assert.equal(report.validationResults.length, 2);
});

test('compareCrossDocumentConsistency checks every pair of names so initials cannot hide a conflict', () => {
  const mkDoc = (id: string, fullName: string) => ({
    ...SYNTHETIC_PASSPORT_DOCUMENTS[0],
    id,
    analysis: {
      ...SYNTHETIC_PASSPORT_DOCUMENTS[0].analysis!,
      documentId: id,
      extractedFields: [
        { key: 'fullName', label: 'Full name', value: fullName, confidence: 1, isSensitive: false },
      ],
    },
  });
  const docs = [
    mkDoc('d1', 'K. A. Perera'),
    mkDoc('d2', 'Kamal Bandara Perera'),
    mkDoc('d3', 'Kasun Anura Perera'),
  ];
  for (const ordered of [docs, [...docs].reverse(), [docs[1], docs[0], docs[2]]]) {
    const issues = compareCrossDocumentConsistency(ordered);
    const nameIssue = issues.find((i) => i.fieldKey === 'fullName');
    assert.equal(nameIssue?.status, 'potential_mismatch');
  }
});

test('readiness assessment is independent of document upload order', () => {
  const passport = MOCK_SERVICES[0];
  const session = {
    ...INITIAL_APPLICATION_SESSIONS[0],
    eligibilityAnswers: { scopeConfirmed: 'yes', marriedName: 'no', includeProfession: 'no' },
  };
  const forward = calculateReadinessAssessment({
    reportId: 'order-1',
    service: passport,
    session,
    documents: SYNTHETIC_PASSPORT_DOCUMENTS,
  });
  const reversed = calculateReadinessAssessment({
    reportId: 'order-2',
    service: passport,
    session,
    documents: [...SYNTHETIC_PASSPORT_DOCUMENTS].reverse(),
  });
  assert.equal(forward.overallScore, reversed.overallScore);
  assert.equal(forward.status, reversed.status);
  assert.deepEqual(
    forward.consistencyIssues.map((i) => [i.fieldKey, i.status]),
    reversed.consistencyIssues.map((i) => [i.fieldKey, i.status])
  );
});

test('compareCrossDocumentConsistency does not treat an empty address as matching', () => {
  const mkAddrDoc = (id: string, address: string) => ({
    ...SYNTHETIC_PASSPORT_DOCUMENTS[0],
    id,
    analysis: {
      ...SYNTHETIC_PASSPORT_DOCUMENTS[0].analysis!,
      documentId: id,
      extractedFields: [
        { key: 'address', label: 'Address', value: address, confidence: 1, isSensitive: false },
      ],
    },
  });
  const issues = compareCrossDocumentConsistency([
    mkAddrDoc('a1', '123 Galle Road, Colombo 03'),
    mkAddrDoc('a2', '   '),
  ]);
  const addrIssue = issues.find((i) => i.fieldKey === 'address');
  assert.equal(addrIssue?.status, 'manual_review_required');
});

test('calculateReadinessAssessment also checks consistency across optional and manual-review documents', () => {
  const passport = MOCK_SERVICES[0];
  const session = { ...INITIAL_APPLICATION_SESSIONS[0], eligibilityAnswers: { scopeConfirmed: 'yes', marriedName: 'no', includeProfession: 'no' } };
  const mandatory = passport.requirements.find((item) => item.id === 'req-passport-nic')!;
  const optionalBirth = { ...passport.requirements.find((item) => item.id === 'req-passport-birth-cert')!, mandatory: false };
  const nicDoc = {
    ...SYNTHETIC_PASSPORT_DOCUMENTS[2],
    requirementId: 'req-passport-nic',
    status: 'requirement_satisfied' as const,
    analysis: {
      ...SYNTHETIC_PASSPORT_DOCUMENTS[2].analysis!,
      detectedType: 'National Identity Card (NIC)',
      extractedFields: [
        { key: 'fullName', label: 'Full name', value: 'Nimal Perera', confidence: 1, isSensitive: false },
        { key: 'identificationNumber', label: 'NIC', value: '199413502418', confidence: 1, isSensitive: true },
      ],
    },
  };
  const optionalBirthDoc = {
    ...SYNTHETIC_PASSPORT_DOCUMENTS[1],
    requirementId: 'req-passport-birth-cert',
    status: 'requirement_satisfied' as const,
    analysis: {
      ...SYNTHETIC_PASSPORT_DOCUMENTS[1].analysis!,
      detectedType: 'Birth Certificate',
      extractedFields: [
        { key: 'fullName', label: 'Full name', value: 'Kamal Silva', confidence: 1, isSensitive: false },
        { key: 'dateOfBirth', label: 'DOB', value: '1994-05-14', confidence: 1, isSensitive: false },
      ],
    },
  };
  const report = calculateReadinessAssessment({
    reportId: 'opt-consistency',
    service: { ...passport, requirements: [mandatory, optionalBirth] },
    session,
    documents: [nicDoc, optionalBirthDoc],
  });
  assert.equal(report.overallScore, 100);
  assert.notEqual(report.status, 'ready_for_preparation');
  assert.ok(report.consistencyIssues.some((c) => c.fieldKey === 'fullName' && c.status === 'potential_mismatch'));
});
