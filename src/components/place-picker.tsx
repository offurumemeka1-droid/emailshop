import { useMemo, useState } from "react";
import { X } from "lucide-react";
import { CONTINENTS, COUNTRIES, expandPlaces, placeName } from "@/lib/places";

type Option = { id: string; name: string; hint: string };

const ALL_OPTIONS: Option[] = [
  ...CONTINENTS.map((c) => ({
    id: c.id,
    name: c.name,
    hint: c.id === "world" ? "Every country" : `Continent · ${c.codes.length} countries`,
  })),
  ...COUNTRIES.map((c) => ({ id: c.code, name: c.name, hint: c.continent })),
];

export function PlacePicker({
  value,
  onChange,
}: {
  value: string[];
  onChange: (next: string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);

  const options = useMemo(() => {
    const q = query.trim().toLowerCase();
    return ALL_OPTIONS.filter(
      (o) => !value.includes(o.id) && (!q || o.name.toLowerCase().includes(q)),
    );
  }, [query, value]);

  const add = (id: string) => {
    onChange([...value, id]);
    setQuery("");
    setOpen(false);
  };

  const total = expandPlaces(value).length;

  return (
    <div
      className="relative"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) {
          // If the user typed an exact match before leaving the field, commit it
          const exact = options.find((o) => o.name.toLowerCase() === query.trim().toLowerCase());
          if (exact) {
            add(exact.id);
          } else {
            setOpen(false);
          }
        }
      }}
    >
      <div className="flex min-h-11 flex-wrap items-center gap-1.5 border-2 border-foreground bg-card px-2 py-1.5">
        {value.map((id) => (
          <span
            key={id}
            className="inline-flex items-center gap-1 border border-foreground bg-secondary py-0.5 pr-1 pl-2 text-sm font-medium"
          >
            {placeName(id)}
            <button
              type="button"
              aria-label={`Remove ${placeName(id)}`}
              onClick={() => onChange(value.filter((v) => v !== id))}
              className="p-0.5 hover:bg-foreground hover:text-background"
            >
              <X className="size-3" />
            </button>
          </span>
        ))}
        <input
          id="place-input"
          role="combobox"
          aria-expanded={open}
          aria-controls="place-options"
          aria-autocomplete="list"
          autoComplete="off"
          value={query}
          placeholder={value.length ? "Add another…" : "Type a country or continent"}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={(e) => {
            const first = options[0];
            if (e.key === "Enter") {
              e.preventDefault();
              if (first) {
                add(first.id);
              }
            } else if (e.key === "Escape") {
              setOpen(false);
            } else if (e.key === "Backspace" && !query && value.length) {
              onChange(value.slice(0, -1));
            }
          }}
          className="min-w-40 flex-1 bg-transparent px-1 py-1 text-sm outline-hidden placeholder:text-muted-foreground"
        />
      </div>
      {open && (
        <div
          id="place-options"
          role="listbox"
          aria-label="Countries and continents"
          className="absolute top-full right-0 left-0 z-20 mt-1 max-h-64 overflow-y-auto border-2 border-foreground bg-popover shadow-hard"
        >
          {options.length === 0 ? (
            <p className="px-3 py-2 text-sm text-muted-foreground">
              No country or continent matches.
            </p>
          ) : (
            options.map((o) => (
              <button
                key={o.id}
                type="button"
                role="option"
                aria-selected={false}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => add(o.id)}
                className="flex w-full items-baseline justify-between gap-3 px-3 py-1.5 text-left text-sm hover:bg-brand hover:text-brand-foreground"
              >
                <span className="font-medium">{o.name}</span>
                <span className="shrink-0 text-xs opacity-70">{o.hint}</span>
              </button>
            ))
          )}
        </div>
      )}
      <p className="mt-1.5 text-xs text-muted-foreground">
        {total === 0
          ? "Pick countries, whole continents, or Worldwide for every country."
          : `${total} ${total === 1 ? "country" : "countries"} will be searched.`}
      </p>
    </div>
  );
}
