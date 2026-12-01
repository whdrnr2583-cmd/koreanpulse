/** UTC monthly anniversary, retaining the original day across short months. */
export function timestamp(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const normalized = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value)
    ? value.replace(' ', 'T')+'Z' : value;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

export function monthlyWindowStart(anchor: number, now: number): number {
  const a = new Date(anchor), current = new Date(now);
  let months = (current.getUTCFullYear()-a.getUTCFullYear())*12+current.getUTCMonth()-a.getUTCMonth();
  const at = (offset: number) => {
    const first = new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth()+offset, 1));
    const lastDay = new Date(Date.UTC(first.getUTCFullYear(),first.getUTCMonth()+1,0)).getUTCDate();
    return Date.UTC(first.getUTCFullYear(),first.getUTCMonth(),Math.min(a.getUTCDate(),lastDay),
      a.getUTCHours(),a.getUTCMinutes(),a.getUTCSeconds(),a.getUTCMilliseconds());
  };
  if (at(months)>now) months--;
  return Math.max(anchor,at(months));
}
