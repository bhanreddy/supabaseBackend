export const MULTIPLE_ANSWER_BEHAVIOR = {
  INVALID: 'invalid',
  NEGATIVE: 'negative',
  ZERO: 'zero',
  REVIEW: 'review',
};

export function normalizeDetectedAnswers(raw = []) {
  return (raw || []).map((item) => ({
    questionNumber: item.questionNumber ?? item.question_number,
    detectedOption: item.detectedOption ?? item.detected_option ?? 'BLANK',
    manualOverrideOption: item.manualOverrideOption ?? item.manual_override_option ?? null,
    confidence: item.confidence != null ? Number(item.confidence) : 0,
    fillRatio: item.fillRatio ?? item.fill_ratio ?? 0,
    isMultiple: Boolean(item.isMultiple ?? item.is_multiple),
    isBlank: Boolean(item.isBlank ?? item.is_blank),
    isAmbiguous: Boolean(item.isAmbiguous ?? item.is_ambiguous),
    crop: item.crop ?? null,
    allOptions: item.allOptions ?? item.all_options ?? {},
  }));
}

/**
 * Evaluates student answers against an answer key.
 */
export function evaluateAnswers({ detectedAnswers, answerKeyQuestions, markingConfig = {} }) {
  const defaultPositive = Number(markingConfig.positive_marks_per_question ?? 1.0);
  const defaultNegative = Math.abs(Number(markingConfig.negative_marks_per_question ?? 0.0));
  const defaultBlank = Number(markingConfig.blank_marks_per_question ?? 0.0);
  const multipleBehavior = markingConfig.multiple_answer_behavior || MULTIPLE_ANSWER_BEHAVIOR.INVALID;

  const keyMap = new Map();
  answerKeyQuestions.forEach((k) => {
    keyMap.set(k.question_number, {
      correctOption: (k.correct_option || '').toUpperCase().trim(),
      weightage: k.weightage != null ? Number(k.weightage) : defaultPositive,
      negativeWeightage:
        k.negative_weightage != null ? Math.abs(Number(k.negative_weightage)) : defaultNegative,
    });
  });

  const answers = normalizeDetectedAnswers(detectedAnswers);

  let correctCount = 0;
  let wrongCount = 0;
  let blankCount = 0;
  let multipleCount = 0;
  let totalScore = 0;
  // A missing detection cannot reduce the maximum.
  const maxPossibleScore = [...keyMap.values()].reduce((sum, item) => sum + item.weightage, 0);
  const seen = new Set();

  const evaluatedAnswers = answers.map((item) => {
    const qNum = item.questionNumber;
    const key = keyMap.get(qNum);
    if (seen.has(qNum)) throw new Error('Repeated OMR question number');
    seen.add(qNum);

    const effectiveOption = (item.manualOverrideOption || item.detectedOption || 'BLANK')
      .toUpperCase()
      .trim();
    const overridden = !!item.manualOverrideOption;
    const isBlank = effectiveOption === 'BLANK' || (!overridden && item.isBlank);
    const isMultiple = effectiveOption === 'MULTIPLE' || (!overridden && item.isMultiple);
    const isAmbiguous = !overridden && item.isAmbiguous;

    let isCorrect = false;
    let marksAwarded = 0;

    const weight = key ? key.weightage : defaultPositive;
    const negWeight = key ? key.negativeWeightage : defaultNegative;
    if (isAmbiguous) {
      marksAwarded = 0;
    } else if (isBlank) {
      blankCount++;
      marksAwarded = defaultBlank;
      isCorrect = false;
    } else if (isMultiple) {
      multipleCount++;
      if (multipleBehavior === MULTIPLE_ANSWER_BEHAVIOR.NEGATIVE) {
        marksAwarded = -negWeight;
      } else {
        marksAwarded = 0;
      }
      isCorrect = false;
    } else if (!key) {
      marksAwarded = 0;
    } else if (effectiveOption === key.correctOption) {
      correctCount++;
      isCorrect = true;
      marksAwarded = weight;
    } else {
      // Wrong answer
      wrongCount++;
      isCorrect = false;
      marksAwarded = -negWeight;
    }

    totalScore += marksAwarded;

    return {
      questionNumber: qNum,
      detectedOption: item.detectedOption,
      effectiveOption,
      manualOverrideOption: item.manualOverrideOption || null,
      correctOption: key ? key.correctOption : null,
      confidence: item.confidence,
      fillRatio: item.fillRatio,
      isMultiple,
      isBlank,
      isAmbiguous,
      allOptions: item.allOptions,
      crop: item.crop,
      isCorrect,
      marksAwarded: Number(marksAwarded.toFixed(2)),
    };
  });

  // Keep the raw penalty total for review. Percentages and official marks have a floor of zero.
  const roundedTotal = Number(totalScore.toFixed(2));
  const roundedMax = Number(maxPossibleScore.toFixed(2));
  const percentage = roundedMax > 0 ? Number(((Math.max(0, roundedTotal) / roundedMax) * 100).toFixed(2)) : 0;

  return {
    correctCount,
    wrongCount,
    blankCount,
    multipleCount,
    totalScore: roundedTotal,
    maxPossibleScore: roundedMax,
    percentage,
    evaluatedAnswers,
  };
}
