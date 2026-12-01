# Language grammar

The grammar consumes every token in a registered sentence form. A complete parse must yield one canonical interpretation. It uses NFKC, bounded tokenization, terminal punctuation handling, explicit synonym maps and Indic digit folding. Script selection recognizes Telugu and Devanagari. When no Indic script is present, an explicit response preference can override the English default.

A class is an integer from 1 through 12 with an optional single-letter section. English accepts forms such as `Class 8A` and `Grade 8 Section A`. Telugu accepts forms such as `౮ తరగతి`. Hindi accepts forms such as `कक्षा ८`. English class and section markers are supported inside the Telugu and Hindi templates. Free code-switching, transliteration and student names are outside the accepted grammar.

| Operation | English | Telugu | Hindi |
| --- | --- | --- | --- |
| Count absences | How many students were absent yesterday? | నిన్న ఎంతమంది విద్యార్థులు గైర్హాజరయ్యారు? | बीते कल कितने विद्यार्थी अनुपस्थित थे? |
| Summary | Attendance summary for Class 8 yesterday | నిన్న 8 తరగతి హాజరు సారాంశం | बीते कल कक्षा 8 की उपस्थिति का सारांश |
| Absence list | List absent students in Class 8 yesterday | నిన్న 8 తరగతి లో గైర్హాజరైన విద్యార్థుల జాబితా | बीते कल कक्षा 8 में अनुपस्थित विद्यार्थियों की सूची |
| Comparison | Compare Class 8 and Class 7 attendance yesterday | నిన్న 8 తరగతి మరియు 7 తరగతి హాజరును పోల్చండి | बीते कल कक्षा 8 और कक्षा 7 की उपस्थिति की तुलना करें |
| Class follow-up | What about Class 8? | 8 తరగతి సంగతి ఏమిటి? | कक्षा 8 का क्या? |
| Comparison follow-up | Compare it with Class 7 | 7 తరగతి తో పోల్చండి | कक्षा 7 से तुलना करें |

Use `today`, `yesterday`, their explicit localized equivalents, or an ISO date. Date-range reports accept `2025-10-01 to 2025-10-15`, with `నుంచి` in Telugu and `से` in Hindi. A stand-alone Hindi `कल` requires a rephrased question because it can refer to either day. Single-edit or adjacent-transposition corrections for a few English keywords are offered as selectable suggestions. They require the user to submit the corrected text.

The TypeScript grammar packs and the golden corpus specify the accepted forms. Telugu and Hindi copy has automated coverage for the documented phrases. Native-speaker review is pending.


Fee forms include `Fee collection summary yesterday`, `నిన్న ఫీజు వసూళ్ల సారాంశం` and `बीते कल फीस संग्रह का सारांश`. Each compiles to the same fee operation and date range, differing only in response locale.

Copilot advertises an executable example for every permitted operation in the selected language. The compiler tests those examples for all three languages. More examples are available from the empty conversation screen.

- `List absent students in Class 8 yesterday with overdue school fees` combines a recorded absence date with current overdue installments. `Overdue school fees for Class 8 A` requests a current balance list.
- `Timetable for Class 8 A today` and `Published exam performance for Class 8 A 2025-10-01` require a section. The latter date is the exam publication date.
- `Student profile for admission number ADM-123` uses an exact admission number. `Search event documents for sports` searches visible titles and extracted text. These identifiers and terms are excluded from persisted conversation context.
- `Monthly admission application growth` and `Quarterly admission application growth` select two completed periods. The same query in Telugu or Hindi yields the same calendar intent.


The Reports picker searches the permitted examples in the selected language. Selecting a report fills the composer for review. Example forms include `Monthly attendance trend for Class 8 A`, `Quarterly fee collection trend`, `Daily attendance for Class 8 2025-10-01 to 2025-10-07` and `Attendance for admission number ADM-123 yesterday`.

Range-capable reports also support this week, last week, this month, and last month in English, Telugu and Hindi. Weeks start on Monday. Current attendance and financial ranges end on school-local today. Workload this week instead covers the full Monday–Sunday schedule. Previous ranges cover the complete preceding week or month.

## Principal workflow phrases

- Full report patterns and examples are listed in [Intent catalog](INTENT_CATALOG.md). Indic digits normalize before validation. Supported mixed phrases include `Class ౮ A` and `कक्षा ८ A`.
- “Only Class 8 A” retains a supported report’s metric and absolute window. “Show the students behind that total” applies to a single-day absence count. “Compare with last year” applies to a management report and keeps its chosen calendar dates.
- A parent brief accepts the configured current or previous term in a full admission-number question. Copilot clears the student reference after answering. Duplicate exact names prompt for the admission number.
- Bare requests such as “latest exam”, “fees due”, and “staff missing” ask for the missing class, ledger, or staff-status detail before executing.


## 11 November accepted forms

| Question family | English | Telugu | Hindi |
| --- | --- | --- | --- |
| Incomplete registers | Which classes have incomplete attendance today? | ఈరోజు హాజరు నమోదు అసంపూర్తిగా ఉన్న తరగతులు | आज किन कक्षाओं की उपस्थिति अधूरी है |
| Threshold | Overdue school fees above ₹5,000 | ౫౦౦౦ కంటే ఎక్కువ గడువు దాటిన పాఠశాల ఫీజులు | ५००० से अधिक बकाया स्कूल फीस |
| Ledger and method | Fee collections by ledger and payment method this month | ఈ నెల లెడ్జర్ మరియు చెల్లింపు పద్ధతి వారీగా ఫీజు వసూళ్లు | इस महीने खाते और भुगतान विधि के अनुसार फीस संग्रह |
| Workload | Which teachers have the highest workload this week? | ఈ వారం ఉపాధ్యాయుల పీరియడ్ల సంఖ్య | इस हफ्ते शिक्षकों के निर्धारित पीरियड |
| Library | Which library loans are overdue? | గడువు దాటిన గ్రంథాలయ పుస్తకాల రుణాలు | पुस्तकालय की अतिदेय पुस्तकें |
| Enrollment | Compare confirmed enrollments this month with last year | ఈ నెల విద్యార్థులుగా మారిన ప్రవేశాలను గత సంవత్సరంతో పోల్చండి | इस महीने हुए पुष्ट नामांकन की पिछले वर्ष से तुलना करें |

The two requested mixed-language attendance forms compile exactly. `Class 8 A attendance ఈ నెల ఎలా ఉంది?` and `Class 8 A की इस महीने attendance दिखाओ` retain the same cohort and month-to-date window. An explicit prefix such as “Please”, “Could you”, “దయచేసి” or “कृपया” is accepted. Only registered patterns execute.

All 45 operations have exact parser fixtures through the advertised examples and equivalent factual HTTP answers in all three locales. Additional assertions cover the four new query dimensions. Screen loading, empty, error, input and source-control copy is deterministic. Other legacy metric/card labels and catalog descriptions still include English. Machine verification does not replace native-speaker review.
