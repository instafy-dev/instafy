// Similar revisions usually differ at the end. Move only the ellipsis to
// the start. The filename itself keeps its own reading direction.
export function FileViewLabel({ label, siblings }: { label: string; siblings: readonly string[] }) {
  const start = label.slice(0, 4);
  const similar = siblings.filter(other => other !== label && other.startsWith(start));
  if (!similar.length) return <>{label}</>;

  // On a very narrow tab let a repeated extension wrap out of view before
  // sacrificing the version. Never hide a difference in file type.
  const extension = label.match(/\.[a-z0-9]{1,10}$/iu)?.[0];
  const common = extension && extension !== label && similar.every(name => name.endsWith(extension)) ? extension : "";
  return <span className="flex max-h-[1lh] flex-wrap justify-center overflow-hidden">
    <span dir="rtl" className="min-w-0 truncate"><bdi>{common ? label.slice(0, -common.length) : label}</bdi></span>
    {common && <span className="shrink-0">{common}</span>}
  </span>;
}
