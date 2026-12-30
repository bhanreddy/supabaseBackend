import type { Clarification, Locale } from './contracts.js';

type Templates = {
  classDefaulters(count: string, amount: string): string;
  admissionEnquiries(count: string): string;
  pendingStaffLeave(count: string): string;
  pendingComplaints(count: string): string;
  attentionItems(leaves: string, complaints: string, approvals: string): string;
  sourceFreshness: string;
  enrollmentComparison(current: string, previous: string): string;
  libraryOverdue(count: string): string;
  unmarkedClasses(count: string): string;
  incompleteClasses(count: string): string;
  feeLedgerMethods(count: string): string;
  noRegisters: string;
  staffOnLeave(count: string): string;
  admissionStages(count: string): string;
  routeCapacity(count: string): string;
  approvalsBreakdown(count: string): string;
  parentMeetingBrief(name: string): string;
  briefing: string;
  uncoveredPeriods(count: string): string;
  plansBehind(count: string): string;
  approvedExpenses(total: string): string;
  managementReport: string;
  repeatedAbsences(count: string): string;
  examSchedule(count: string): string;
  tripExceptions(count: string): string;
  dailyAttendance(count: string): string;
  feePaymentMethods(count: string): string;
  classAttendance(shown: string, total: string): string;
  attendanceTrend(current: string, previous: string): string;
  feeTrend(current: string, previous: string): string;
  studentAttendance(name: string, attendance: string): string;
  noMarks: string;
  count(absent: string): string;
  summary(percent: string): string;
  list(shown: string, total: string): string;
  teacherWorkload(count: string): string;
  applicationGrowth(current: string, previous: string): string;
  examPerformance(name: string): string;
  warningSummary(count: string, critical: string): string;
  documentMatches(count: string): string;
  studentProfile(name: string): string;
  timetable(count: string): string;
  noTimetable: string;
  feeCollection(amount: string): string;
  schoolFeeDues(count: string, amount: string): string;
  absentWithSchoolFeeDues(count: string, amount: string): string;
  comparison: string;
  compareAbsences: string;
  empty: string;
  clarify: Record<Clarification, string>;
};

const englishSmallNumbers: Record<string, string> = {
  '1': 'One', '2': 'Two', '3': 'Three', '4': 'Four', '5': 'Five',
  '6': 'Six', '7': 'Seven', '8': 'Eight', '9': 'Nine', '10': 'Ten',
  '11': 'Eleven', '12': 'Twelve',
};
function spokenCount(count: string): string {
  return englishSmallNumbers[count] ?? count;
}

export const templates: Record<Locale, Templates> = {
  'en-IN': {
    classDefaulters: (count, amount) => `${count} students with outstanding school fees · INR ${amount}. Transport and arrears excluded.`,
    admissionEnquiries: count => `${count} admission enquiries across all academic years.`,
    pendingStaffLeave: count => `${count} pending staff leave requests in your accessible records.`,
    pendingComplaints: count => `${count} open or in-progress complaints in your accessible records.`,
    attentionItems: (leaves, complaints, approvals) => `Needs attention: ${leaves} pending staff leaves, ${complaints} complaints, ${approvals} permitted approvals.`,
    sourceFreshness: 'Live read of currently stored records. Historical dates do not reconstruct earlier revisions or deleted records.',
    enrollmentComparison: (current, previous) => `Students enrolled through admissions: ${current} in the selected dates, ${previous} in the same dates last year.`,
    libraryOverdue: count => `Unreturned overdue library loans · ${count}`,
    incompleteClasses: count => `${spokenCount(count)} ${count === '1' ? 'class still has' : 'classes still have'} incomplete attendance.`,
    feeLedgerMethods: count => `Posted fees across ${count} ledger and payment method groups.`,
    noRegisters: 'Attendance registers are not expected on this date.',
    unmarkedClasses: count => `${count} classes have not marked attendance.`,
    staffOnLeave: count => `${count} staff members are on approved leave.`,
    admissionStages: count => `Admission applications across ${count} stages.`,
    routeCapacity: count => `Transport capacity for ${count} active routes.`,
    approvalsBreakdown: count => `Pending approvals across ${count} categories.`,
    parentMeetingBrief: name => `Parent meeting brief for ${name}.`,
    repeatedAbsences: count => `Students who met the recorded absence threshold · ${count}`,
    managementReport: 'School management report.',
    approvedExpenses: total => `Total approved and paid expenses · INR ${total}`,
    plansBehind: count => `Approved subject plans behind expected progress · ${count}`,
    uncoveredPeriods: count => `Scheduled periods needing cover · ${count}`,
    briefing: 'School morning briefing.',
    examSchedule: count => `Published exam timetable papers in this window · ${count}`,
    tripExceptions: count => `Morning routes requiring review · ${count}`,
    dailyAttendance: count => `Daily attendance. ${count} recorded marks in the requested dates.`,
    feePaymentMethods: count => `Posted fees were recorded under ${count} payment methods.`,
    classAttendance: (shown, total) => `Showing ${shown} of ${total} classes with recorded attendance.`,
    attendanceTrend: (current, previous) => `Recorded attendance. Latest complete period ${current}. Preceding period ${previous}.`,
    feeTrend: (current, previous) => `Posted fee collections. Latest complete period INR ${current}. Preceding period INR ${previous}.`,
    studentAttendance: (name, attendance) => `${name} had ${attendance}% attendance based on recorded marks.`,
    noMarks: 'no marks',
    teacherWorkload: count => `Scheduled workload for ${count} teachers.`,
    applicationGrowth: (current, previous) => `Submitted applications: ${current} in the latest complete period, compared with ${previous} in the preceding period.`,
    examPerformance: name => `Published subject averages for ${name}.`,
    warningSummary: (count, critical) => `Attendance warnings: ${count}. Below the critical threshold: ${critical}.`,
    studentProfile: name => `Student record for ${name}.`,
    timetable: count => `Scheduled periods shown: ${count}.`,
    noTimetable: 'No timetable slots were found for that section and date.',
    documentMatches: count => `Matching event documents shown: ${count}. Search includes titles and available extracted text.`,
    schoolFeeDues: (count, amount) => `Students with overdue school fees: ${count}. Total overdue: INR ${amount}.`,
    absentWithSchoolFeeDues: (count, amount) => `Students marked absent with overdue school fees: ${count}. Total overdue: INR ${amount}.`,
    feeCollection: amount => `Posted fee collections total INR ${amount}.`,
    count: absent => absent === '1' ? '1 student was marked absent.' : `${absent} students were marked absent.`,
    summary: percent => `Attendance was ${percent}% based on recorded marks.`,
    list: (shown, total) => `Showing ${shown} of ${total} recorded absences.`,
    comparison: 'The comparison uses recorded attendance marks for both groups.',
    compareAbsences: 'The comparison counts students marked absent in each group.',
    empty: 'No attendance marks were found for the requested group and dates.',
    clarify: {
      exam_needs_scope: 'Do you mean scheduled exams or published results? For results, include the class, section and subject or publication date.',
      amount_required: 'Which overdue balance threshold should I use?',
      fee_needs_ledger: 'Which fee ledger and due date do you mean? Copilot can show current overdue school installments or posted collections for a date range.',
      staff_needs_status: 'Do you mean recorded staff absences, approved leave or timetable coverage? Include the date.',
      route_not_found: 'No active route matches that name or code.',
      student_ambiguous: 'More than one student matches. Please use the admission number.',
      academic_period_unavailable: 'The requested academic period is missing or ambiguous in the school calendar.',
      exam_not_found: 'No published exam for that class and section was found on that publication date.',
      exam_required: 'Which exam should I check? Say the exam name.',
      exam_ambiguous: 'More than one exam has that name. Use the exam name and academic year shown on the Exams screen.',
      rule_unavailable: 'This report needs an enabled school attendance rule with valid warning and critical thresholds and a minimum mark count.',
      section_required: 'Which section should I use?',
      student_not_found: 'No student with that admission number was found in your school.',
      unsupported: 'Which school report would you like? Include the topic and any date or class. Open Reports to see what you can ask about.',
      ambiguous: 'Specify two distinct groups or restate the attendance question with the exact groups.',
      context_required: 'Start with an attendance question and specify a class if you want to compare it.',
      date_required: 'Which date or period should I use?',
      invalid_date: 'Specify a valid school date. Counts and lists require one date. Summaries and comparisons allow up to 31 days.',
      unknown_scope: 'The class or section was not found for those dates. Check the name and dates.',
    },
  },
  'te-IN': {    classDefaulters: (count, amount) => `${count} మంది విద్యార్థుల పాఠశాల ఫీజు బకాయి · INR ${amount}. రవాణా మరియు పాత బకాయిలు చేర్చలేదు.`,
    admissionEnquiries: count => `అన్ని విద్యా సంవత్సరాల్లో ${count} ప్రవేశ విచారణలు.`,
    pendingStaffLeave: count => `మీకు అందుబాటులో ఉన్న రికార్డుల్లో ${count} పెండింగ్ సిబ్బంది సెలవులు.`,
    pendingComplaints: count => `మీకు అందుబాటులో ఉన్న రికార్డుల్లో ${count} పెండింగ్ ఫిర్యాదులు.`,
    attentionItems: (leaves, complaints, approvals) => `సమీక్ష అవసరం: ${leaves} సెలవులు, ${complaints} ఫిర్యాదులు, ${approvals} అనుమతులు.`,
    sourceFreshness: 'ప్రస్తుతం నిల్వ చేసిన రికార్డుల నుంచి సేకరించాం. గత తేదీలు పాత సవరణలు లేదా తొలగించిన రికార్డులను పునర్నిర్మించవు.',
    enrollmentComparison: (current, previous) => `ప్రవేశాల ద్వారా నమోదైన విద్యార్థులు: ఎంచుకున్న తేదీల్లో ${current}, గత సంవత్సరం అదే తేదీల్లో ${previous}.`,
    libraryOverdue: count => `గడువు దాటి తిరిగి ఇవ్వని గ్రంథాలయ పుస్తకాలు · ${count}`,
    incompleteClasses: count => `${count} తరగతుల్లో హాజరు నమోదు ఇంకా అసంపూర్తిగా ఉంది.`,
    feeLedgerMethods: count => `${count} లెడ్జర్ మరియు చెల్లింపు పద్ధతి సమూహాల్లో ఫీజు వసూళ్లు.`,
    noRegisters: 'ఈ తేదీన హాజరు నమోదు అవసరం లేదు.',
    unmarkedClasses: count => `${count} తరగతుల్లో హాజరు నమోదు కాలేదు.`,
    staffOnLeave: count => `${count} మంది సిబ్బంది ఆమోదిత సెలవులో ఉన్నారు.`,
    admissionStages: count => `${count} దశల్లో ప్రవేశ దరఖాస్తులు ఉన్నాయి.`,
    routeCapacity: count => `${count} సక్రియ రవాణా మార్గాల సామర్థ్యం.`,
    approvalsBreakdown: count => `${count} విభాగాల్లో పెండింగ్ ఆమోదాలు ఉన్నాయి.`,
    parentMeetingBrief: name => `${name} కోసం తల్లిదండ్రుల సమావేశ నివేదిక.`,
    repeatedAbsences: count => `నమోదైన గైర్హాజరు పరిమితిని చేరుకున్న విద్యార్థులు · ${count}`,
    managementReport: 'పాఠశాల యాజమాన్య నివేదిక.',
    approvedExpenses: total => `ఆమోదించిన మరియు చెల్లించిన మొత్తం ఖర్చులు · INR ${total}`,
    plansBehind: count => `ఆశించిన పురోగతి కంటే వెనుకబడిన బోధన ప్రణాళికలు · ${count}`,
    uncoveredPeriods: count => `ప్రత్యామ్నాయ ఉపాధ్యాయుడు అవసరమైన పీరియడ్లు · ${count}`,
    briefing: 'పాఠశాల ఉదయపు నివేదిక.',
    examSchedule: count => `ఈ తేదీల్లో ప్రచురించిన పరీక్షల పత్రాలు · ${count}`,
    tripExceptions: count => `పరిశీలించాల్సిన ఉదయపు బస్సు మార్గాలు · ${count}`,
    dailyAttendance: count => `రోజువారీ హాజరు. ఎంచుకున్న తేదీల్లో ${count} హాజరు నమోదులు.`,
    feePaymentMethods: count => `${count} చెల్లింపు పద్ధతుల్లో ఫీజు వసూళ్లు నమోదయ్యాయి.`,
    classAttendance: (shown, total) => `హాజరు నమోదైన ${total} తరగతుల్లో ${shown} చూపుతున్నాం.`,
    attendanceTrend: (current, previous) => `నమోదైన హాజరు. చివరి పూర్తి కాలం ${current}. ముందరి కాలం ${previous}.`,
    feeTrend: (current, previous) => `నమోదైన ఫీజు వసూళ్లు. చివరి పూర్తి కాలం INR ${current}. ముందరి కాలం INR ${previous}.`,
    studentAttendance: (name, attendance) => `నమోదైన వివరాల ప్రకారం ${name} హాజరు ${attendance}%.`,
    noMarks: 'నమోదులు లేవు',
    teacherWorkload: count => `${count} మంది ఉపాధ్యాయుల పీరియడ్ల వివరాలు.`,
    applicationGrowth: (current, previous) => `చివరి పూర్తి కాలంలో ${current}, దాని ముందరి కాలంలో ${previous} దరఖాస్తులు సమర్పించారు.`,
    examPerformance: name => `${name} పరీక్షలో ప్రచురించిన సబ్జెక్టు సగటులు.`,
    warningSummary: (count, critical) => `హాజరు హెచ్చరికలు ${count}. తీవ్ర పరిమితి కంటే తక్కువ ${critical}.`,
    studentProfile: name => `${name} విద్యార్థి రికార్డు.`,
    timetable: count => `చూపిన పీరియడ్లు ${count}.`,
    noTimetable: 'ఆ తేదీకి తరగతి విభాగం టైమ్‌టేబుల్ లేదు.',
    documentMatches: count => `సరిపోలిన ఈవెంట్ పత్రాలు ${count}. శీర్షికలు, అందుబాటులో ఉన్న పాఠ్యం వెతికాం.`,
    schoolFeeDues: (count, amount) => `గడువు దాటిన పాఠశాల ఫీజులు ఉన్న విద్యార్థులు ${count}. మొత్తం బకాయి INR ${amount}.`,
    absentWithSchoolFeeDues: (count, amount) => `గైర్హాజరైన విద్యార్థుల్లో గడువు దాటిన పాఠశాల ఫీజులు ఉన్నవారు ${count}. మొత్తం బకాయి INR ${amount}.`,
    feeCollection: amount => `నమోదైన ఫీజు వసూళ్ల మొత్తం INR ${amount}.`,
    count: absent => `${absent} మంది విద్యార్థులు గైర్హాజరైనట్లు నమోదైంది.`,
    summary: percent => `నమోదైన వివరాల ప్రకారం హాజరు ${percent}%.`,
    list: (shown, total) => `నమోదైన ${total} గైర్హాజర్లలో ${shown} చూపిస్తున్నాం.`,
    comparison: 'రెండు వర్గాల నమోదైన హాజరు వివరాల ఆధారంగా పోలిక ఇచ్చాం.',
    compareAbsences: 'ప్రతి వర్గంలో గైర్హాజరైనట్లు నమోదైన విద్యార్థుల సంఖ్యను పోల్చాం.',
    empty: 'ఎంచుకున్న వర్గానికి, తేదీలకు హాజరు వివరాలు లేవు.',
    clarify: {
      exam_needs_scope: 'షెడ్యూల్ చేసిన పరీక్షలా, ప్రచురించిన ఫలితాలా? ఫలితాల కోసం తరగతి, విభాగం, విషయం లేదా ప్రచురణ తేదీ ఇవ్వండి.',
      amount_required: 'బకాయి మొత్తం ఏ పరిమితి కంటే ఎక్కువ ఉండాలి?',
      fee_needs_ledger: 'ఏ ఫీజు ఖాతా, ఏ గడువు తేదీ? పాఠశాల వాయిదాల బకాయిలు లేదా నిర్దిష్ట తేదీల్లో నమోదైన వసూళ్లను చూపగలను.',
      staff_needs_status: 'నమోదైన గైర్హాజరా, ఆమోదిత సెలవా, లేదా టైమ్‌టేబుల్ కవరేజీనా? తేదీ ఇవ్వండి.',
      route_not_found: 'ఆ పేరుతో లేదా కోడ్‌తో సక్రియ మార్గం లేదు.',
      student_ambiguous: 'ఒకరి కంటే ఎక్కువ మంది విద్యార్థులు సరిపోలారు. అడ్మిషన్ నంబర్ ఇవ్వండి.',
      academic_period_unavailable: 'పాఠశాల క్యాలెండర్‌లో ఈ విద్యా కాలం లేదు లేదా అస్పష్టంగా ఉంది.',
      exam_not_found: 'ఆ ప్రచురణ తేదీకి ఆ తరగతి విభాగానికి పరీక్ష కనిపించలేదు.',
      exam_required: 'ఏ పరీక్షను చూడాలి? పరీక్ష పేరు చెప్పండి.',
      exam_ambiguous: 'ఆ పేరుతో ఒకటి కంటే ఎక్కువ పరీక్షలు ఉన్నాయి. పరీక్షల స్క్రీన్‌లోని పేరును మరియు విద్యా సంవత్సరాన్ని చూడండి.',
      rule_unavailable: 'ఈ నివేదికకు పాఠశాలలో హాజరు పరిమితులు, కనీస నమోదుల సంఖ్య అవసరం.',
      section_required: 'ఏ సెక్షన్ కావాలి?',
      student_not_found: 'ఆ అడ్మిషన్ నంబర్‌తో విద్యార్థి కనిపించలేదు.',
      unsupported: 'మీకు ఏ పాఠశాల నివేదిక కావాలి? విషయం, అవసరమైన తేదీ లేదా తరగతి చెప్పండి. అందుబాటులో ఉన్న వివరాల కోసం నివేదికలు తెరవండి.',
      ambiguous: 'వేర్వేరు రెండు వర్గాలను ఎంచుకోండి లేదా తరగతి, విభాగం వివరాలతో ప్రశ్నను మళ్లీ అడగండి.',
      context_required: 'ముందుగా హాజరు గురించి అడగండి. పోల్చాలంటే ఒక తరగతిని పేర్కొనండి.',
      date_required: 'ఏ తేదీ లేదా కాలానికి కావాలి?',
      invalid_date: 'సరైన తేదీని ఇవ్వండి. సంఖ్య లేదా జాబితా కోసం ఒక తేదీ, సారాంశం లేదా పోలిక కోసం గరిష్ఠంగా 31 రోజులు ఇవ్వండి.',
      unknown_scope: 'ఆ తేదీలకు తరగతి లేదా విభాగం కనిపించలేదు. పేరు, తేదీలు తనిఖీ చేయండి.',
    },
  },
  'hi-IN': {    classDefaulters: (count, amount) => `${count} विद्यार्थियों का स्कूल शुल्क बकाया · INR ${amount}। परिवहन और पुराने बकाया शामिल नहीं हैं।`,
    admissionEnquiries: count => `सभी शैक्षणिक वर्षों में ${count} प्रवेश पूछताछ।`,
    pendingStaffLeave: count => `आपके उपलब्ध रिकॉर्ड में ${count} लंबित कर्मचारी छुट्टियाँ।`,
    pendingComplaints: count => `आपके उपलब्ध रिकॉर्ड में ${count} लंबित शिकायतें।`,
    attentionItems: (leaves, complaints, approvals) => `ध्यान दें: ${leaves} छुट्टियाँ, ${complaints} शिकायतें, ${approvals} अनुमोदन।`,
    sourceFreshness: 'वर्तमान में सहेजे गए रिकॉर्ड से जानकारी ली गई है। पुरानी तारीखें पुराने संशोधन या हटाए गए रिकॉर्ड को पुनर्निर्मित नहीं करतीं।',
    enrollmentComparison: (current, previous) => `प्रवेश प्रक्रिया से नामांकित विद्यार्थी: चुनी हुई अवधि में ${current}, पिछले वर्ष इसी अवधि में ${previous}।`,
    libraryOverdue: count => `वापस न की गई अतिदेय पुस्तकालय पुस्तकें · ${count}`,
    incompleteClasses: count => `${count} कक्षाओं की उपस्थिति अभी भी अधूरी है।`,
    feeLedgerMethods: count => `${count} खाते और भुगतान विधि समूहों में फीस संग्रह।`,
    noRegisters: 'इस तारीख को उपस्थिति दर्ज करना अपेक्षित नहीं है।',
    unmarkedClasses: count => `${count} कक्षाओं में उपस्थिति दर्ज नहीं हुई है।`,
    staffOnLeave: count => `${count} कर्मचारी स्वीकृत छुट्टी पर हैं।`,
    admissionStages: count => `${count} चरणों में प्रवेश आवेदन हैं।`,
    routeCapacity: count => `${count} सक्रिय मार्गों की परिवहन क्षमता।`,
    approvalsBreakdown: count => `${count} श्रेणियों में लंबित अनुमोदन हैं।`,
    parentMeetingBrief: name => `${name} के लिए अभिभावक बैठक विवरण।`,
    repeatedAbsences: count => `दर्ज अनुपस्थिति की सीमा तक पहुँचे विद्यार्थी · ${count}`,
    managementReport: 'स्कूल प्रबंधन रिपोर्ट।',
    approvedExpenses: total => `स्वीकृत और भुगतान किए गए कुल खर्च · INR ${total}`,
    plansBehind: count => `अपेक्षित प्रगति से पीछे चल रही स्वीकृत योजनाएँ · ${count}`,
    uncoveredPeriods: count => `वैकल्पिक शिक्षक की जरूरत वाले पीरियड · ${count}`,
    briefing: 'स्कूल की सुबह की रिपोर्ट।',
    examSchedule: count => `इस अवधि में प्रकाशित परीक्षा समय-सारणी के प्रश्नपत्र · ${count}`,
    tripExceptions: count => `समीक्षा के लिए सुबह के बस मार्ग · ${count}`,
    dailyAttendance: count => `दिनवार उपस्थिति। चुनी गई तारीखों पर ${count} उपस्थिति प्रविष्टियाँ।`,
    feePaymentMethods: count => `${count} भुगतान विधियों से फीस संग्रह दर्ज हुआ।`,
    classAttendance: (shown, total) => `दर्ज उपस्थिति वाली ${total} कक्षाओं में से ${shown} दिखाई गई हैं।`,
    attendanceTrend: (current, previous) => `दर्ज उपस्थिति। पिछली पूरी अवधि ${current}। उससे पहले की अवधि ${previous}।`,
    feeTrend: (current, previous) => `दर्ज फीस संग्रह। पिछली पूरी अवधि INR ${current}। उससे पहले की अवधि INR ${previous}।`,
    studentAttendance: (name, attendance) => `दर्ज विवरण के अनुसार ${name} की उपस्थिति ${attendance}% रही।`,
    noMarks: 'कोई उपस्थिति दर्ज नहीं',
    teacherWorkload: count => `${count} शिक्षकों के निर्धारित पीरियड।`,
    applicationGrowth: (current, previous) => `पिछली पूरी अवधि में ${current} और उससे पहले की अवधि में ${previous} आवेदन जमा हुए।`,
    examPerformance: name => `${name} के प्रकाशित विषय औसत।`,
    warningSummary: (count, critical) => `उपस्थिति चेतावनियाँ: ${count}। गंभीर सीमा से नीचे: ${critical}।`,
    studentProfile: name => `${name} का विद्यार्थी रिकॉर्ड।`,
    timetable: count => `दिखाए गए पीरियड: ${count}।`,
    noTimetable: 'उस अनुभाग और तारीख के लिए कोई समय सारणी नहीं मिली।',
    documentMatches: count => `दिखाए गए मिलते-जुलते कार्यक्रम दस्तावेज़: ${count}। खोज में शीर्षक और उपलब्ध पाठ शामिल हैं।`,
    schoolFeeDues: (count, amount) => `बकाया स्कूल फीस वाले विद्यार्थी ${count} हैं। कुल बकाया INR ${amount} है।`,
    absentWithSchoolFeeDues: (count, amount) => `अनुपस्थित विद्यार्थियों में ${count} की स्कूल फीस बकाया है। कुल बकाया INR ${amount} है।`,
    feeCollection: amount => `दर्ज फीस संग्रह का कुल योग INR ${amount} है।`,
    count: absent => `${absent} विद्यार्थियों की अनुपस्थिति दर्ज की गई।`,
    summary: percent => `दर्ज विवरण के आधार पर उपस्थिति ${percent}% रही।`,
    list: (shown, total) => `दर्ज ${total} अनुपस्थितियों में से ${shown} दिखाई जा रही हैं।`,
    comparison: 'तुलना दोनों समूहों की दर्ज उपस्थिति पर आधारित है।',
    compareAbsences: 'दोनों समूहों में अनुपस्थित दर्ज किए गए विद्यार्थियों की संख्या की तुलना की गई है।',
    empty: 'चुने गए समूह और तारीखों के लिए कोई उपस्थिति दर्ज नहीं मिली।',
    clarify: {
      exam_needs_scope: 'निर्धारित परीक्षाएँ चाहिए या प्रकाशित परिणाम? परिणाम के लिए कक्षा, अनुभाग और विषय या प्रकाशन की तारीख बताएँ।',
      amount_required: 'बकाया राशि किस सीमा से अधिक होनी चाहिए?',
      fee_needs_ledger: 'किस फीस खाते और किस देय तारीख की बात है? स्कूल की बकाया किस्तें या चुनी हुई तारीखों में दर्ज संग्रह देख सकते हैं।',
      staff_needs_status: 'दर्ज अनुपस्थिति, स्वीकृत छुट्टी या समय-सारणी की कवरेज चाहिए? तारीख बताएँ।',
      route_not_found: 'इस नाम या कोड से कोई सक्रिय मार्ग नहीं मिला।',
      student_ambiguous: 'एक से अधिक विद्यार्थी मिले। प्रवेश संख्या का उपयोग करें।',
      academic_period_unavailable: 'स्कूल कैलेंडर में यह शैक्षणिक अवधि उपलब्ध नहीं है या अस्पष्ट है।',
      exam_not_found: 'उस प्रकाशन तारीख पर उस कक्षा और अनुभाग की परीक्षा नहीं मिली।',
      exam_required: 'किस परीक्षा के अंक देखें? परीक्षा का नाम बताइए।',
      exam_ambiguous: 'इस नाम की एक से अधिक परीक्षाएँ हैं। परीक्षा स्क्रीन पर नाम और शैक्षणिक वर्ष देखें।',
      rule_unavailable: 'इस रिपोर्ट के लिए स्कूल की उपस्थिति सीमाएँ और न्यूनतम दर्ज दिनों की संख्या चाहिए।',
      section_required: 'कौन सा सेक्शन चाहिए?',
      student_not_found: 'उस प्रवेश संख्या वाला विद्यार्थी नहीं मिला।',
      unsupported: 'आपको कौन-सी स्कूल रिपोर्ट चाहिए? विषय और ज़रूरत के अनुसार तारीख या कक्षा बताएं। उपलब्ध विकल्प देखने के लिए रिपोर्ट खोलें।',
      ambiguous: 'दो अलग समूह चुनें या समूहों के नाम के साथ अपना प्रश्न फिर पूछें।',
      context_required: 'पहले उपस्थिति का प्रश्न पूछें। तुलना के लिए एक कक्षा का नाम दें।',
      date_required: 'किस तारीख या अवधि के लिए?',
      invalid_date: 'सही तारीख दें। गिनती या सूची के लिए एक तारीख और सारांश या तुलना के लिए अधिकतम 31 दिन दें।',
      unknown_scope: 'उन तारीखों के लिए कक्षा या अनुभाग नहीं मिला। नाम और तारीखें जांचें।',
    },
  },
};

export const localizedErrors: Record<string, readonly [string, string]> = {
  "UNAUTHORIZED": [
    "స్కూల్ఐఎంఎస్ కోపైలట్ ఉపయోగించడానికి సైన్ ఇన్ చేయండి.",
    "SchoolIMS कोपायलट के लिए साइन इन करें।"
  ],
  "FORBIDDEN": [
    "ఈ కార్యాచరణకు మీకు అనుమతి లేదు.",
    "आपको इस कार्य की अनुमति नहीं है।"
  ],
  "INVALID_REQUEST": [
    "అభ్యర్థనను సరిచూసి మళ్లీ ప్రయత్నించండి.",
    "अनुरोध जाँचें और फिर प्रयास करें।"
  ],
  "CONVERSATION_NOT_FOUND": [
    "క్రియాశీల సంభాషణను ప్రారంభించండి లేదా ఎంచుకోండి.",
    "सक्रिय बातचीत शुरू करें या चुनें।"
  ],
  "CONVERSATION_LIMIT": [
    "కొత్తది తెరవడానికి ముందు ఒక సంభాషణను మూసివేయండి.",
    "नई बातचीत खोलने से पहले एक सक्रिय बातचीत बंद करें।"
  ],
  "ANSWER_NOT_FOUND": [
    "ఈ సమాధానానికి అభిప్రాయం ఇవ్వడం ఇప్పుడు సాధ్యం కాదు.",
    "इस जवाब पर अब प्रतिक्रिया नहीं दी जा सकती।"
  ],
  "CONVERSATION_BUSY": [
    "ప్రస్తుత అభ్యర్థన పూర్తయ్యే వరకు వేచి ఉండండి.",
    "वर्तमान अनुरोध पूरा होने तक प्रतीक्षा करें।"
  ],
  "RATE_LIMITED": [
    "అభ్యర్థనలు ఎక్కువయ్యాయి. కాసేపటి తర్వాత ప్రయత్నించండి.",
    "बहुत अधिक अनुरोध हैं। थोड़ी देर बाद प्रयास करें।"
  ],
  "SERVICE_UNAVAILABLE": [
    "కోపైలట్ తాత్కాలికంగా అందుబాటులో లేదు.",
    "कोपायलट अस्थायी रूप से उपलब्ध नहीं है।"
  ]
};
