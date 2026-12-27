// A stable visual cue for the same project on the launcher and detail view.
// The mark has no relationship to secret data, access level or health.
export function ProjectMark({ name }: { name: string }) {
  const words = name.trim().split(/[\s_./-]+/u).filter(Boolean);
  const initials = (Array.from(words[0] ?? '')[0] ?? '') +
    (Array.from(words[1] ?? '')[0] ?? Array.from(words[0] ?? '')[1] ?? '');
  const color = Array.from(name).reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 5, 0);
  return <span aria-hidden="true" className={`ks-project-mark ks-mark-${color}`}>{initials.toUpperCase() || '•'}</span>;
}
