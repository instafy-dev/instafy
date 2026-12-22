import { Checkbox } from "../../../components/Checkbox";

export type AudiencePerson = { userId: string; name: string; description?: string | null };

/** Search can hide selected people. They still count toward the limit. */
export function AudienceChecklist({ people, selected, limit, disabled, onChange }: {
  people: readonly AudiencePerson[];
  selected: readonly AudiencePerson[];
  limit: number;
  disabled?: boolean;
  onChange: (people: AudiencePerson[]) => void;
}) {
  const ids = new Set(selected.map(person => person.userId));
  return people.map(person => {
    const checked = ids.has(person.userId);
    return <Checkbox key={person.userId} label={person.name} description={person.description}
      className="sm:pointer-fine:py-1.5" isSelected={checked} isDisabled={disabled || (!checked && ids.size >= limit)}
      onChange={on => onChange(on ? [...selected, person] : selected.filter(item => item.userId !== person.userId))} />;
  });
}
