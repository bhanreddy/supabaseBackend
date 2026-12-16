import { examTotalMaximum } from '../services/marksTotalsService.js';
import { buildSpecialMarksRegister } from './specialMarksRegister.js';

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

const subjects = {
  telugu: 'TEL', tel: 'TEL', hindi: 'HIN', hin: 'HIN', english: 'ENG', eng: 'ENG',
  math: 'MATH', maths: 'MATH', mathematics: 'MATH',
  physicalscience: 'PHY', physicalsciences: 'PHY', physics: 'PHY', phy: 'PHY', ps: 'PHY',
  biologicalscience: 'BIO', biologicalsciences: 'BIO', biology: 'BIO', bio: 'BIO', bs: 'BIO',
  science: 'SCI', socialscience: 'SOC', socialsciences: 'SOC', socialstudies: 'SOC', social: 'SOC', soc: 'SOC',
};
const subjectOrder = ['TEL', 'HIN', 'ENG', 'MATH', 'PHY', 'BIO', 'SOC'];
const papersPerPage = 8;
const studentsPerPage = 35;
const bodyHeightMm = 225;
const ordinals = new Intl.PluralRules('en', { type: 'ordinal' });

export const SPECIAL_MARKS_PDF_ORDERS = ['roll_number', 'rank_asc'];
export const SPECIAL_MARKS_PDF_LAYOUTS = ['by_section', 'combined'];

const summaries = [
  { key: 'marks', label: 'TOT', width: 53, style: 'total' },
  { key: 'progress', label: 'Progress', width: 64, style: 'progress' },
  { key: 'section_rank', label: 'RANK', width: 52, style: 'rank' },
  { key: 'complete_rank', label: 'CLASS<br>RANK', width: 50, style: 'rank' },
  { key: 'percentage', label: 'PERCENTAGE<br>(%)', width: 60, style: 'percentage outcome' },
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

function studentPageRanges(rows) {
  const ranges = [];
  let start = 0;
  let height = 0;
  for (let row = 0; row < rows.length; row += 1) {
    const { studentName, sectionName } = rows[row];
    const estimatedLines = Math.max(Math.ceil(String(studentName ?? '').length / 16),
      Math.ceil(String(sectionName ?? '').length / 5));
    const rowHeight = Math.max(6.05, 2.65 * estimatedLines + 0.5);
    if (row > start && (row - start >= studentsPerPage || height + rowHeight > bodyHeightMm)) {
      ranges.push([start, row]);
      start = row;
      height = 0;
    }
    height += rowHeight;
  }
  ranges.push([start, rows.length]);
  return ranges;
}

function groupSections(sections, pdfLayout) {
  if (pdfLayout !== 'combined') return sections.map((section) => [section]);
  const sectionsByClass = new Map();
  for (const section of sections) {
    const { class_id: classId } = section.classSection;
    if (!sectionsByClass.has(classId)) sectionsByClass.set(classId, []);
    sectionsByClass.get(classId).push(section);
  }
  return sectionsByClass.values();
}

function prepareRegister(sections, pdfOrder, rankKey) {
  const paperColumns = new Map();
  const maximums = new Set();
  const rows = [];
  for (const { classSection, papers, students } of sections) {
    // Match section overrides by subject and maximum, while keeping each student's own scoring rules.
    const paperKeys = papers.map((paper) => {
      const name = String(paper.subject_name ?? '');
      const key = JSON.stringify([paper.subject_id ?? paper.subject_name ?? paper.exam_subject_id, Number(paper.max_marks || 0)]);
      if (!paperColumns.has(key)) {
        const label = subjects[name.toLowerCase().replace(/[^a-z]/g, '')] || name;
        const order = subjectOrder.indexOf(label);
        paperColumns.set(key, { key, paper, label, order: order < 0 ? subjectOrder.length : order });
      }
      return key;
    });
    const register = buildSpecialMarksRegister(papers, students);
    const summaryIndex = new Map(register.summaryColumns.map(({ key }, index) => [key, index]));
    if (!students.length) maximums.add(examTotalMaximum(papers));
    for (const [index, student] of students.entries()) {
      const { examMaximum, paperCells, summaryCells } = register.rows[index];
      maximums.add(examMaximum);
      const marks = new Map(paperKeys.map((key, paperIndex) => [key, paperCells[paperIndex][0]]));
      const summaryHtml = summaries.map(({ key, style }) => {
        const i = summaryIndex.get(key);
        const value = summaryCells[i];
        const text = key === 'progress'
          ? `${value > 0 ? '+' : ''}${cellValue(value)}`
          : cellValue(value, register.summaryColumns[i].format);
        return `<td class="${style}">${text}</td>`;
      }).join('');
      rows.push({
        studentName: student.student_name,
        sectionName: classSection.section_name,
        rank: student[rankKey] ?? Infinity,
        marks,
        summaryHtml,
      });
    }
  }
  // Stable sorting preserves the roster order for ties and students without a rank.
  if (pdfOrder === 'rank_asc') rows.sort((a, b) => a.rank === b.rank ? 0 : a.rank - b.rank);
  return {
    orderedPapers: [...paperColumns.values()].sort((a, b) => a.order - b.order),
    maximum: [...maximums].sort((a, b) => a - b).join(' / '),
    rows,
  };
}

export function buildSpecialMarksPrint({ schoolName, exam, sections, pdfOrder = 'roll_number', pdfLayout = 'by_section' }) {
  const pages = [];
  let studentCount = 0;
  const rankKey = pdfLayout === 'combined' ? 'complete_class_rank' : 'rank';
  for (const group of groupSections(sections, pdfLayout)) {
    const { classSection } = group[0];
    const { orderedPapers, maximum, rows } = prepareRegister(group, pdfOrder, rankKey);
    const sectionName = group.length > 1 ? 'All sections' : escapeHtml(classSection.section_name);
    const className = escapeHtml(titleForClass(classSection.class_name));
    const paperPanels = Math.max(1, Math.ceil(orderedPapers.length / papersPerPage));
    studentCount += rows.length;
    for (const [rowStart, rowEnd] of studentPageRanges(rows)) {
      for (let panel = 0; panel < paperPanels; panel += 1) {
        const paperStart = panel * papersPerPage;
        const paperEnd = paperStart + papersPerPage;
        const pagePapers = orderedPapers.slice(paperStart, paperEnd);
        const widths = [33, 133, 39, ...pagePapers.map(() => 45), ...summaries.map(({ width }) => width)];
        const totalWidth = widths.reduce((sum, width) => sum + width, 0);
        const cols = widths.map((width) => `<col style="width:${100 * width / totalWidth}%">`).join('');
        const summaryHead = summaries.map(({ key, label, style }) => {
          if (key === 'marks') return `<th>${label}</th>`;
          const heading = key === 'section_rank' && group.length > 1 ? 'SEC<br>RANK' : label;
          return `<th rowspan="2" class="${style}">${heading}</th>`;
        }).join('');
        const rowsHtml = rows.slice(rowStart, rowEnd).map((row, index) => {
          const marks = pagePapers.map(({ key }) => `<td class="mark">${cellValue(row.marks.get(key))}</td>`).join('');
          return `<tr><td>${rowStart + index + 1}</td><td class="student">${escapeHtml(row.studentName)}</td><td class="section">${escapeHtml(row.sectionName)}</td>${marks}${row.summaryHtml}</tr>`;
        }).join('');
        pages.push(`<section class="sheet"><table><colgroup>${cols}</colgroup><thead>
          <tr class="school-heading"><th colspan="${widths.length}">${escapeHtml(schoolName || 'School')}</th></tr>
          <tr class="exam-heading"><th colspan="${widths.length}">${escapeHtml(exam.name)} (${className} - ${sectionName})${paperPanels > 1 ? ` · Papers ${panel + 1}/${paperPanels}` : ''}</th></tr>
          <tr><th rowspan="2">S NO</th><th rowspan="2">NAME</th><th rowspan="2">SEC</th>
            ${pagePapers.map(({ label }) => `<th>${escapeHtml(label)}</th>`).join('')}${summaryHead}</tr>
          <tr class="maximum">${pagePapers.map(({ paper }) => `<th>${cellValue(Number(paper.max_marks || 0))}</th>`).join('')}<th>${cellValue(maximum)}</th></tr></thead>
          <tbody>${rowsHtml || `<tr><td colspan="${widths.length}">No students match the selected filters.</td></tr>`}</tbody></table>
          <p>Progress = total marks − previous Special Exam total. A dash means one or both totals are unavailable.</p></section>`);
      }
    }
  }
  return {
    page_count: pages.length, student_count: studentCount, marks_mode: 'original', pdf_orientation: 'portrait',
    html: `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(exam.name)} - Special Exam Marks</title><style>
      @page{size:A4 portrait;margin:0}
      *{box-sizing:border-box}body{margin:0;color:#000;background:#fff;font-family:'Times New Roman',Georgia,serif;print-color-adjust:exact;-webkit-print-color-adjust:exact}
      .sheet{width:209mm;min-height:296mm;padding:18.8mm 11mm;break-after:page;page-break-after:always}.sheet:last-child{break-after:auto;page-break-after:auto}
      .sheet p{font-size:7.5pt;margin:2mm 0 0}
      table{width:100%;table-layout:fixed;border-collapse:collapse;font-size:7.5pt}
      th,td{border:.18mm solid #000;text-align:center;vertical-align:middle;padding:.25mm .3mm;line-height:1.12}
      th{height:3.35mm;background:#fff2cc;color:#00f;font-size:6.1pt;overflow-wrap:anywhere;text-transform:uppercase}
      .school-heading th,.exam-heading th{height:5.7mm;color:#000;border-color:transparent;font-weight:700}
      .school-heading th{background:#e06666;font-size:13pt}.exam-heading th{background:#b6d7a8;font-size:10pt}
      .maximum th{font-size:6.4pt}th.percentage{font-size:4pt;white-space:nowrap}
      td{height:6.05mm;white-space:nowrap}tr{break-inside:avoid;page-break-inside:avoid}
      td.student{background:#9fc5e8;text-transform:uppercase;font-size:6.3pt;font-weight:700;white-space:normal;overflow-wrap:anywhere}
      td.section{font-weight:700;white-space:normal;overflow-wrap:anywhere}td.mark{font-family:Arial,sans-serif;font-size:8.3pt}
      td.total,td.rank,td.outcome{font-style:italic;font-weight:700}td.total{background:#d9d2e9;font-size:9.4pt}
      th.progress{font-size:5.5pt}td.progress{background:#e7e2f0;font-weight:700}
      td.rank{background:#ffe599;font-size:9pt}td.outcome{background:#b6d7a8;font-size:7.4pt}
      th.verdict,td.verdict{text-align:left;padding-left:.55mm;font-style:italic}th.verdict{text-transform:none}td.verdict{white-space:normal}
    </style></head><body>${pages.join('')}</body></html>`,
  };
}
