/** Search terms and selected student identities need not appear in HTTP logs. */
export function redactAnalyticsUrl(value) {
  const url = String(value || '');
  if (/\/media\/smartqr(?:[/?]|$)/i.test(url)) return '/media/smartqr/[redacted]';
  if (/^\/q\//i.test(url)) return '/q/[redacted]';
  return /\/results\/(?:exam-intelligence|exam-analytics|teacher-marks-analysis)(?:[/?]|$)/i.test(url) ? url.split('?')[0] : url;
}
