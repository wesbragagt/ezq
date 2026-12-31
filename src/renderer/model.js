export const differs = (a, b, tolerance = 0.05) => a.some((v, i) => Math.abs(v - b[i]) > tolerance);

export function statusText(sink) {
  const target = sink.targetLabel || sink.target;
  if (sink.status === 'running') return `Playing to ${target}`;
  if (sink.status === 'waiting') return `Waiting for ${target}`;
  if (sink.status === 'off') return 'Sink is off';
  return sink.error || 'Sink failed';
}
