import { examMaximumForStudents } from '../services/marksTotalsService.js';
import { buildSpecialMarksRegister } from './specialMarksRegister.js';

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

const subjects = {
  telugu: 'TEL', tel: 'TEL', hindi: 'HIN', hin: 'HIN', english: 'ENG', eng: 'ENG',
  math: 'MATH', maths: 'MATH', mathematics: 'MATH',
  physicalscience: 'PHY', physicalsciences: 'PHY', physics: 'PHY', phy: 'PHY', ps: 'PHY',
  biologicalscience: 'BIO', biologicalsciences: 'BIO', biology: 'BIO', bio: 'BIO', bs: 'BIO',
  socialscience: 'SOC', socialsciences: 'SOC', socialstudies: 'SOC', social: 'SOC', soc: 'SOC',
};
const subjectOrder = ['TEL', 'HIN', 'ENG', 'MATH', 'PHY', 'BIO', 'SOC'];
const papersPerPage = 8;
const studentsPerPage = 35;
const bodyHeightMm = 225;
const ordinals = new Intl.PluralRules('en', { type: 'ordinal' });

const summaries = [
  { key: 'marks', label: 'TOT', width: 53, style: 'total' },
  { key: 'section_rank', label: 'RANK', width: 52, style: 'rank' },
  { key: 'complete_rank', label: 'CLASS<br>RANK', width: 50, style: 'rank' },
  { key: 'percentage', label: 'PERCENTAGE<br>(%)', width: 50, style: 'percentage outcome' },
  { key: 'gpa', label: 'GPA', width: 52, style: 'outcome' },
  { key: 'verdict', label: 'Pass/Fail<br>Verdict', width: 86, style: 'verdict outcome' },
];

function titleForClass(name) {
  const grade = /^(?:class\s+)?(\d+)(?:st|nd|rd|th)?$/i.exec(name);
  if (!grade) return name;
  const suffix = { one: 'ST', two: 'ND', few: 'RD', other: 'TH' }[ordinals.select(Number(grade[1]))];
  return `${grade[1]}${suffix}`;
}

function cellValue(value, format) {
  if (typeof value !== 'number') return escapeHtml(value);
  if (format) return `${value.toFixed(2)}${format.includes('%') ? '%' : ''}`;
  return String(Number(value.toFixed(2)));
}

function studentPageRanges(students) {
  const ranges = [];
  let start = 0;
  let height = 0;
  for (let row = 0; row < students.length; row += 1) {
    const estimatedLines = Math.ceil(String(students[row].student_name ?? '').length / 16);
    const rowHeight = Math.max(6.05, 2.65 * estimatedLines + 0.5);
    if (row > start && (row - start >= studentsPerPage || height + rowHeight > bodyHeightMm)) {
      ranges.push([start, row]);
      start = row;
      height = 0;
    }
    height += rowHeight;
  }
  ranges.push([start, students.length]);
  return ranges;
}

export function buildSpecialMarksPrint({ schoolName, exam, sections }) {
  const pages = [];
  let studentCount = 0;
  for (const { classSection, papers, students } of sections) {
    const orderedPapers = papers.map((paper) => {
      const name = String(paper.subject_name ?? '');
      const label = subjects[name.toLowerCase().replace(/[^a-z]/g, '')] || name;
      return { paper, label, order: subjectOrder.indexOf(label) };
    }).sort((a, b) => (a.order < 0 ? subjectOrder.length : a.order) - (b.order < 0 ? subjectOrder.length : b.order));
    const { summaryColumns, rows } = buildSpecialMarksRegister(orderedPapers.map(({ paper }) => paper), students);
    const summaryIndex = new Map(summaryColumns.map(({ key }, index) => [key, index]));
    const sectionName = escapeHtml(classSection.section_name);
    const className = escapeHtml(titleForClass(classSection.class_name));
    const maximum = examMaximumForStudents(papers, students);
    const paperPanels = Math.max(1, Math.ceil(orderedPapers.length / papersPerPage));
    studentCount += students.length;
    for (const [rowStart, rowEnd] of studentPageRanges(students)) {
      for (let panel = 0; panel < paperPanels; panel += 1) {
        const paperStart = panel * papersPerPage;
        const paperEnd = paperStart + papersPerPage;
        const pagePapers = orderedPapers.slice(paperStart, paperEnd);
        const widths = [33, 133, 39, ...pagePapers.map(() => 45), ...summaries.map(({ width }) => width)];
        const totalWidth = widths.reduce((sum, width) => sum + width, 0);
        const cols = widths.map((width) => `<col style="width:${100 * width / totalWidth}%">`).join('');
        const summaryHead = summaries.map(({ key, label, style }) => key === 'marks'
          ? `<th>${label}</th>` : `<th rowspan="2" class="${style}">${label}</th>`).join('');
        const rowsHtml = rows.slice(rowStart, rowEnd).map(({ paperCells, summaryCells }, index) => {
          const row = rowStart + index;
          const marks = paperCells.slice(paperStart, paperEnd).map(([value]) => `<td class="mark">${cellValue(value)}</td>`).join('');
          const summary = summaries.map(({ key, style }) => {
            const i = summaryIndex.get(key);
            return `<td class="${style}">${cellValue(summaryCells[i], summaryColumns[i].format)}</td>`;
          }).join('');
          return `<tr><td>${row + 1}</td><td class="student">${escapeHtml(students[row].student_name)}</td><td class="section">${sectionName}</td>${marks}${summary}</tr>`;
        }).join('');
        pages.push(`<section class="sheet"><table><colgroup>${cols}</colgroup><thead>
          <tr class="school-heading"><th colspan="${widths.length}">${escapeHtml(schoolName || 'School')}</th></tr>
          <tr class="exam-heading"><th colspan="${widths.length}">${escapeHtml(exam.name)} (${className} - ${sectionName})${paperPanels > 1 ? ` · Papers ${panel + 1}/${paperPanels}` : ''}</th></tr>
          <tr><th rowspan="2">S NO</th><th rowspan="2">NAME</th><th rowspan="2">SEC</th>
            ${pagePapers.map(({ label }) => `<th>${escapeHtml(label)}</th>`).join('')}${summaryHead}</tr>
          <tr class="maximum">${pagePapers.map(({ paper }) => `<th>${cellValue(Number(paper.max_marks || 0))}</th>`).join('')}<th>${cellValue(maximum)}</th></tr></thead>
          <tbody>${rowsHtml || `<tr><td colspan="${widths.length}">No students match the selected filters.</td></tr>`}</tbody></table></section>`);
      }
    }
  }
  return {
    page_count: pages.length, student_count: studentCount, marks_mode: 'original', pdf_orientation: 'portrait',
    html: `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(exam.name)} - Special Exam Marks</title><style>
      @page{size:A4 portrait;margin:0}
      *{box-sizing:border-box}body{margin:0;color:#000;background:#fff;font-family:'Times New Roman',Georgia,serif;print-color-adjust:exact;-webkit-print-color-adjust:exact}
      .sheet{width:209mm;min-height:296mm;padding:18.8mm 17.5mm;break-after:page;page-break-after:always}.sheet:last-child{break-after:auto;page-break-after:auto}
      table{width:100%;table-layout:fixed;border-collapse:collapse;font-size:7.5pt}
      th,td{border:.18mm solid #000;text-align:center;vertical-align:middle;padding:.25mm .3mm;line-height:1.12}
      th{height:3.35mm;background:#fff2cc;color:#00f;font-size:6.1pt;overflow-wrap:anywhere;text-transform:uppercase}
      .school-heading th,.exam-heading th{height:5.7mm;color:#000;border-color:transparent;font-weight:700}
      .school-heading th{background:#e06666;font-size:13pt}.exam-heading th{background:#b6d7a8;font-size:10pt}
      .maximum th{font-size:6.4pt}th.percentage{font-size:4pt;white-space:nowrap}
      td{height:6.05mm;white-space:nowrap}tr{break-inside:avoid;page-break-inside:avoid}
      td.student{background:#9fc5e8;text-transform:uppercase;font-size:6.3pt;font-weight:700;white-space:normal;overflow-wrap:anywhere}
      td.section{font-weight:700}td.mark{font-family:Arial,sans-serif;font-size:8.3pt}
      td.total,td.rank,td.outcome{font-style:italic;font-weight:700}td.total{background:#d9d2e9;font-size:9.4pt}
      td.rank{background:#ffe599;font-size:9pt}td.outcome{background:#b6d7a8;font-size:7.4pt}
      th.verdict,td.verdict{text-align:left;padding-left:.55mm;font-style:italic}th.verdict{text-transform:none}td.verdict{white-space:normal}
    </style></head><body>${pages.join('')}</body></html>`,
  };
}
