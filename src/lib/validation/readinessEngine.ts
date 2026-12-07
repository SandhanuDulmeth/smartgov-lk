import type {
  ActionItem,
  ApplicationSession,
  ChecklistStatus,
  ConsistencyIssue,
  GovernmentService,
  ReadinessReport,
  ReadinessStatus,
  ServiceRequirement,
  UploadedDocument,
  ValidationResult,
} from '@/src/types';
import { maskIdNumber } from '../security/masking';

/**
 * Filters a service's requirements using the user's eligibility answers.
 */
export function filterApplicableRequirements(
  requirements: ServiceRequirement[],
  answers: Record<string, string | boolean>
): ServiceRequirement[] {
  return requirements.filter((req) => {
    if (!req.appliesWhen) return true;
    return Object.entries(req.appliesWhen).every(([key, expected]) => {
      if (!(key in answers)) return false;
      return answers[key] === expected;
    });
  });
}

function normalizeNameTokens(name: string): string[] {
  return name
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{M}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Compares extracted names accounting for Sri Lankan initial-expansion conventions
 * (e.g., "K. A. Nimal Perera" vs "Kavinda Arachchige Nimal Perera").
 */
export function evaluateNameMatch(nameA: string, nameB: string): {
  status: ConsistencyIssue['status'];
  explanation: string;
} {
  const cleanA = nameA.trim().toLowerCase().replace(/\s+/g, ' ');
  const cleanB = nameB.trim().toLowerCase().replace(/\s+/g, ' ');
  if (cleanA === cleanB) {
    return {
      status: 'confirmed_match',
      explanation: 'Full name matches identically across documents.',
    };
  }

  const tokensA = normalizeNameTokens(nameA);
  const tokensB = normalizeNameTokens(nameB);
  const lastA = tokensA[tokensA.length - 1];
  const lastB = tokensB[tokensB.length - 1];

  // Check if surnames match and initial letters align with expanded names
  if (lastA && lastB && lastA === lastB) {
    const firstLettersA = tokensA.map((t) => t[0]).join('');
    const firstLettersB = tokensB.map((t) => t[0]).join('');
    if (firstLettersA === firstLettersB) {
      return {
        status: 'manual_review_required',
        explanation:
          'Initials in one document align with the expanded names in another. Officer confirmation or an affidavit may be helpful if initials differ on the application form.',
      };
    }
    const overlap = tokensA.filter((t) => t.length > 2 && tokensB.includes(t));
    if (overlap.length >= 2) {
      return {
        status: 'manual_review_required',
        explanation:
          'Given name and surname match, with minor ordering or middle-name variation detected.',
      };
    }
  }

  return {
    status: 'potential_mismatch',
    explanation:
      'Extracted names differ significantly across uploaded documents and could delay counter processing.',
  };
}

/**
 * Normalizes Sri Lankan old (9 digits + V/X) and new (12-digit) NIC formats where comparable.
 */
export function normalizeNic(nic: string): string {
  return nic.trim().toUpperCase().replace(/\s+/g, '');
}

export function compareNicValues(nicA: string, nicB: string): boolean {
  const a = normalizeNic(nicA);
  const b = normalizeNic(nicB);
  if (a === b) return true;
  // Legacy 9-digit+V/X: YY + DDD + SSSS + V/X -> New 12-digit: 19YY + DDD + 0 + SSSS
  const matchOldA = /^(\d{2})(\d{3})(\d{4})[VX]$/.exec(a);
  const matchNewB = /^19(\d{2})(\d{3})0(\d{4})$/.exec(b);
  if (matchOldA && matchNewB) {
    return (
      matchOldA[1] === matchNewB[1] &&
      matchOldA[2] === matchNewB[2] &&
      matchOldA[3] === matchNewB[3]
    );
  }
  const matchOldB = /^(\d{2})(\d{3})(\d{4})[VX]$/.exec(b);
  const matchNewA = /^19(\d{2})(\d{3})0(\d{4})$/.exec(a);
  if (matchOldB && matchNewA) {
    return (
      matchOldB[1] === matchNewA[1] &&
      matchOldB[2] === matchNewA[2] &&
      matchOldB[3] === matchNewA[3]
    );
  }
  return false;
}

/**
 * Cross-document consistency engine comparing key citizen attributes.
 */
export function compareCrossDocumentConsistency(
  documents: UploadedDocument[]
): ConsistencyIssue[] {
  const analyzed = documents.filter((d) => d.analysis && d.analysis.extractedFields.length > 0);
  if (analyzed.length < 2) {
    return [];
  }

  const issues: ConsistencyIssue[] = [];

  const getFieldEntries = (fieldKey: string) =>
    analyzed
      .map((doc) => {
        const field = doc.analysis?.extractedFields.find((f) => f.key === fieldKey);
        return field
          ? {
              documentId: doc.id,
              documentName: doc.documentType || doc.fileName,
              rawValue: field.value,
              displayValue: field.isSensitive ? maskIdNumber(field.value) : field.value,
              confidence: field.confidence,
            }
          : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

  // 1. Name comparison (pairwise across all documents so initials cannot hide a conflict)
  const nameEntries = getFieldEntries('fullName');
  if (nameEntries.length >= 2) {
    let worstStatus: ConsistencyIssue['status'] = 'confirmed_match';
    let explanation = 'Full name matches consistently across checked documents.';

    for (let i = 0; i < nameEntries.length; i++) {
      for (let j = i + 1; j < nameEntries.length; j++) {
        const check = evaluateNameMatch(nameEntries[i].rawValue, nameEntries[j].rawValue);
        if (check.status === 'potential_mismatch') {
          worstStatus = 'potential_mismatch';
          explanation = check.explanation;
          break;
        }
        if (check.status === 'manual_review_required') {
          worstStatus = 'manual_review_required';
          explanation = check.explanation;
        }
      }
      if (worstStatus === 'potential_mismatch') break;
    }

    issues.push({
      id: 'consistency-fullName',
      fieldKey: 'fullName',
      fieldLabel: 'Full Name',
      status: worstStatus,
      severity:
        worstStatus === 'potential_mismatch'
          ? 'error'
          : worstStatus === 'manual_review_required'
          ? 'warning'
          : 'info',
      comparedDocuments: nameEntries.map((e) => ({
        documentId: e.documentId,
        documentName: e.documentName,
        extractedValue: e.displayValue,
      })),
      explanation,
      recommendation:
        worstStatus === 'confirmed_match'
          ? 'No action needed for full name.'
          : 'Confirm that your application form uses the exact spelling shown on your Birth Certificate and NIC.',
    });
  }

  // 2. Date of Birth comparison
  const dobEntries = getFieldEntries('dateOfBirth');
  if (dobEntries.length >= 2) {
    const uniqueDobs = new Set(dobEntries.map((d) => d.rawValue.trim()));
    const matches = uniqueDobs.size === 1;
    issues.push({
      id: 'consistency-dob',
      fieldKey: 'dateOfBirth',
      fieldLabel: 'Date of Birth',
      status: matches ? 'confirmed_match' : 'potential_mismatch',
      severity: matches ? 'info' : 'error',
      comparedDocuments: dobEntries.map((e) => ({
        documentId: e.documentId,
        documentName: e.documentName,
        extractedValue: e.displayValue,
      })),
      explanation: matches
        ? 'Date of birth matches across all uploaded documents.'
        : 'Date of birth does not match across uploaded documents. This must be corrected before submission.',
      recommendation: matches
        ? 'No action needed for date of birth.'
        : 'Verify your Birth Certificate entry and consult the issuing authority if an amendment is required.',
    });
  }

  // 3. Identification Number (NIC) comparison
  const idEntries = getFieldEntries('identificationNumber');
  if (idEntries.length >= 2) {
    let allMatch = true;
    for (let i = 0; i < idEntries.length && allMatch; i++) {
      for (let j = i + 1; j < idEntries.length; j++) {
        if (!compareNicValues(idEntries[i].rawValue, idEntries[j].rawValue)) {
          allMatch = false;
          break;
        }
      }
    }
    issues.push({
      id: 'consistency-nic',
      fieldKey: 'identificationNumber',
      fieldLabel: 'National Identity Number',
      status: allMatch ? 'confirmed_match' : 'potential_mismatch',
      severity: allMatch ? 'info' : 'error',
      comparedDocuments: idEntries.map((e) => ({
        documentId: e.documentId,
        documentName: e.documentName,
        extractedValue: maskIdNumber(e.rawValue),
      })),
      explanation: allMatch
        ? 'Identification numbers are consistent (masked for privacy).'
        : 'Identification numbers differ between documents.',
      recommendation: allMatch
        ? 'No action needed.'
        : 'Verify that all forms reference your current valid NIC number.',
    });
  }

  // 4. Address comparison
  const addressEntries = getFieldEntries('address');
  if (addressEntries.length >= 2) {
    const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '');
    let allClose = true;
    for (let i = 0; i < addressEntries.length && allClose; i++) {
      const a = norm(addressEntries[i].rawValue);
      for (let j = i + 1; j < addressEntries.length; j++) {
        const b = norm(addressEntries[j].rawValue);
        if (!a || !b) {
          allClose = false;
          break;
        }
        const close = a === b || (b.length >= 6 && a.includes(b.slice(0, 10))) || (a.length >= 6 && b.includes(a.slice(0, 10)));
        if (!close) {
          allClose = false;
          break;
        }
      }
    }
    issues.push({
      id: 'consistency-address',
      fieldKey: 'address',
      fieldLabel: 'Residential Address',
      status: allClose ? 'confirmed_match' : 'manual_review_required',
      severity: allClose ? 'info' : 'warning',
      comparedDocuments: addressEntries.map((e) => ({
        documentId: e.documentId,
        documentName: e.documentName,
        extractedValue: e.displayValue,
      })),
      explanation: allClose
        ? 'Residential address is consistent across documents.'
        : 'Address wording differs slightly across documents. Ensure you carry an updated Grama Niladhari or utility proof if you moved recently.',
      recommendation: allClose
        ? 'No action needed.'
        : 'Carry an up-to-date Grama Niladhari residence confirmation if your NIC shows a previous address.',
    });
  }

  // 5. Expiry checks
  for (const doc of analyzed) {
    if (doc.analysis?.expiryStatus === 'expired') {
      issues.push({
        id: `consistency-expiry-${doc.id}`,
        fieldKey: 'expiryDate',
        fieldLabel: 'Document Validity',
        status: 'potential_mismatch',
        severity: 'error',
        comparedDocuments: [
          {
            documentId: doc.id,
            documentName: doc.documentType || doc.fileName,
            extractedValue: 'Expired',
          },
        ],
        explanation: `${doc.documentType} appears to be expired based on the extracted validity date.`,
        recommendation: `Obtain a valid or renewed ${doc.documentType} before submitting your application.`,
      });
    }
  }

  return issues;
}

/**
 * Evaluates uploaded documents against applicable service requirements and calculates
 * an explicit, explainable readiness score (percentage of applicable mandatory requirements satisfied).
 */
export function calculateReadinessAssessment(params: {
  reportId: string;
  session: ApplicationSession;
  service: GovernmentService;
  documents: UploadedDocument[];
}): ReadinessReport {
  const { reportId, session, service, documents } = params;
  const scopeDeclined = session.eligibilityAnswers.scopeConfirmed === 'no';
  const applicableRequirements = scopeDeclined ? [] : filterApplicableRequirements(
    service.requirements,
    session.eligibilityAnswers
  );
  const unresolvedConditions = service.eligibilityQuestions
    .filter((question) => question.required && !question.options.some(
      (option) => option.value === session.eligibilityAnswers[question.id]
    ))
    .map((question) => question.id);
  if (scopeDeclined) unresolvedConditions.push('scopeConfirmed');
  const matchedIds = new Set<string>();

  const validationResults: ValidationResult[] = applicableRequirements.map((req) => {
    const matchedDoc = documents.find(
      (doc) => !matchedIds.has(doc.id)
        && (!doc.requirementId || doc.requirementId === req.id)
        && doc.documentType === req.documentType
    );

    if (!matchedDoc) {
      return {
        requirementId: req.id,
        requirementTitle: req.title,
        mandatory: req.mandatory,
        status: 'not_uploaded',
        notes: req.mandatory
          ? 'Mandatory requirement has not been uploaded yet.'
          : 'Optional supporting document not uploaded.',
        missingFields: req.requiredFields,
      };
    }

    matchedIds.add(matchedDoc.id);
    const analysis = matchedDoc.analysis;
    if (!analysis || matchedDoc.status === 'pending_review') {
      return {
        requirementId: req.id,
        requirementTitle: req.title,
        mandatory: req.mandatory,
        status: 'pending_review',
        matchedDocumentId: matchedDoc.id,
        notes: 'Document uploaded and awaiting readiness check.',
        missingFields: [],
      };
    }

    const missingFields = [...new Set([
      ...analysis.missingFields,
      ...req.requiredFields.filter((key) => !analysis.extractedFields.some(
        (field) => field.key === key && field.value.trim() && field.confidence >= 0.7
      )),
    ])];
    let derivedStatus: ChecklistStatus;
    if (analysis.imageQuality === 'unclear') {
      derivedStatus = 'unclear_document';
    } else if (matchedDoc.status === 'manual_review_required' && analysis.detectedType === 'Unidentified document') {
      derivedStatus = 'manual_review_required';
    } else if (analysis.detectedType !== req.documentType || matchedDoc.status === 'requires_correction') {
      derivedStatus = 'requires_correction';
    } else if (analysis.expiryStatus === 'expired') {
      derivedStatus = 'requires_correction';
    } else if (missingFields.length > 0) {
      derivedStatus = 'missing_information';
    } else if (analysis.warnings.length > 0 || matchedDoc.status === 'manual_review_required') {
      derivedStatus = 'manual_review_required';
    } else {
      derivedStatus = 'requirement_satisfied';
    }

    return {
      requirementId: req.id,
      requirementTitle: req.title,
      mandatory: req.mandatory,
      status: derivedStatus,
      matchedDocumentId: matchedDoc.id,
      notes:
        analysis.warnings[0] ||
        (derivedStatus === 'requirement_satisfied'
          ? 'All expected key fields met the configured readiness checks.'
          : 'Requires citizen attention before office visit.'),
      missingFields,
    };
  });

  const mandatoryResults = validationResults.filter((r) => r.mandatory);
  const optionalResults = validationResults.filter((r) => !r.mandatory);

  const mandatorySatisfied = mandatoryResults.filter(
    (r) => r.status === 'requirement_satisfied'
  ).length;
  const optionalSatisfied = optionalResults.filter(
    (r) => r.status === 'requirement_satisfied'
  ).length;

  const mandatoryTotal = mandatoryResults.length;
  const overallScore =
    mandatoryTotal > 0 ? Math.round((mandatorySatisfied / mandatoryTotal) * 100) : 0;

  const missingRequirements = validationResults.filter(
    (r) => r.mandatory && r.status === 'not_uploaded'
  );
  const correctionRequired = validationResults.filter(
    (r) =>
      r.status === 'missing_information' ||
      r.status === 'unclear_document' ||
      r.status === 'requires_correction'
  );
  const manualReviewItems = validationResults.filter(
    (r) => r.mandatory && r.status === 'manual_review_required'
  );
  const pendingRequirements = mandatoryResults.filter((r) => r.status === 'pending_review');

  const comparableDocumentIds = new Set(validationResults
    .filter((r) => r.status === 'requirement_satisfied' || r.status === 'manual_review_required')
    .map((r) => r.matchedDocumentId));
  const consistencyIssues = compareCrossDocumentConsistency(
    documents.filter((document) => comparableDocumentIds.has(document.id))
  );
  const hasConsistencyErrors = consistencyIssues.some(
    (c) => c.status === 'potential_mismatch'
  );
  const hasConsistencyManualReview = consistencyIssues.some(
    (c) => c.status === 'manual_review_required'
  );

  // Rule: Missing mandatory documents ALWAYS prevent "ready_for_preparation"
  let status: ReadinessStatus;
  if (!mandatoryTotal || missingRequirements.length > 0 || correctionRequired.some((item) => item.mandatory) || hasConsistencyErrors) {
    status = overallScore >= 50 && missingRequirements.length <= 1 && !hasConsistencyErrors
      ? 'partially_ready'
      : 'action_required';
  } else if (pendingRequirements.length || unresolvedConditions.length || manualReviewItems.length || hasConsistencyManualReview) {
    status = 'manual_review_required';
  } else {
    status = 'ready_for_preparation';
  }

  const actionPlan: ActionItem[] = [];
  if (pendingRequirements.length || unresolvedConditions.length || !mandatoryTotal) {
    actionPlan.push({
      id: 'act-complete-checks', priority: 'high', category: 'confirm',
      title: 'Complete the remaining readiness checks',
      description: 'Confirm that this guide applies to your situation, answer the checklist questions and wait for required analyses to finish.',
    });
  }
  for (const item of manualReviewItems) {
    actionPlan.push({
      id: `act-review-${item.requirementId}`,
      priority: 'high',
      category: 'confirm',
      title: `Review: ${item.requirementTitle}`,
      description: 'Check the flagged details or upload a clearer fictional sample before reassessing.',
      relatedRequirementId: item.requirementId,
    });
  }

  for (const missing of missingRequirements) {
    actionPlan.push({
      id: `act-obtain-${missing.requirementId}`,
      priority: 'high',
      category: 'obtain',
      title: `Obtain and upload: ${missing.requirementTitle}`,
      description: applicableRequirements.find((requirement) => requirement.id === missing.requirementId)?.description ?? missing.notes,
      departmentOrResource: service.department,
      relatedRequirementId: missing.requirementId,
    });
  }

  for (const corr of correctionRequired) {
    actionPlan.push({
      id: `act-fix-${corr.requirementId}`,
      priority: 'high',
      category: corr.status === 'unclear_document' ? 'replace' : 'correct',
      title:
        corr.status === 'unclear_document'
          ? `Re-upload clearer copy: ${corr.requirementTitle}`
          : `Check missing details in: ${corr.requirementTitle}`,
      description:
        corr.missingFields.length > 0
          ? `Expected fields not clearly detected: ${corr.missingFields.join(', ')}. Ensure the full document is visible without glare.`
          : corr.notes,
      relatedRequirementId: corr.requirementId,
    });
  }

  for (const issue of consistencyIssues) {
    if (issue.status === 'potential_mismatch' || issue.status === 'manual_review_required') {
      actionPlan.push({
        id: `act-consistency-${issue.id}`,
        priority: issue.status === 'potential_mismatch' ? 'high' : 'medium',
        category: 'confirm',
        title: `Verify ${issue.fieldLabel} consistency`,
        description: issue.explanation,
        departmentOrResource: service.department,
      });
    }
  }

  actionPlan.push({
    id: 'act-next-official',
    priority: actionPlan.length === 0 ? 'high' : 'low',
    category: 'next_step',
    title: 'Confirm official counter requirements and appointment slot',
    description: `Follow the linked instructions from ${service.department} for originals, copies and current submission arrangements.`,
    departmentOrResource: service.department,
  });

  const recommendations: string[] = [
    `Score reflects ${mandatorySatisfied} of ${mandatoryTotal} applicable mandatory requirements satisfied (not an official approval probability).`,
  ];
  if (missingRequirements.length > 0) {
    recommendations.push(
      `${missingRequirements.length} mandatory document(s) remain missing and must be prepared before application submission.`
    );
  }
  if (hasConsistencyManualReview || hasConsistencyErrors) {
    recommendations.push(
      'Review the cross-document differences before submitting the application.'
    );
  }

  return {
    id: reportId,
    sessionId: session.id,
    serviceId: service.id,
    serviceName: service.name,
    generatedAt: new Date().toISOString(),
    overallScore,
    status,
    mandatoryTotal,
    mandatorySatisfied,
    optionalTotal: optionalResults.length,
    optionalSatisfied,
    validationResults,
    missingRequirements,
    pendingRequirements,
    unresolvedConditions,
    correctionRequired,
    consistencyIssues,
    recommendations,
    actionPlan,
    officialSources: service.officialSources,
    isUnofficialAssessment: true,
    isDemoData: documents.some((document) => document.isDemoSample || document.analysis?.isSimulated),
  };
}
