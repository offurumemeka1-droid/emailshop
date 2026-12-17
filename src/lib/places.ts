// Every country, grouped by continent. Client-safe: used by the picker and the server alike.

const GROUPS: [id: string, name: string, codes: string][] = [
  [
    "africa",
    "Africa",
    "DZ AO BJ BW BF BI CV CM CF TD KM CG CD CI DJ EG GQ ER SZ ET GA GM GH GN GW KE LS LR LY MG MW ML MR MU MA MZ NA NE NG RW ST SN SC SL SO ZA SS SD TZ TG TN UG ZM ZW",
  ],
  [
    "asia",
    "Asia",
    "AF AM AZ BH BD BT BN KH CN CY GE HK IN ID IR IQ IL JP JO KZ KW KG LA LB MO MY MV MN MM NP KP OM PK PS PH QA SA SG KR LK SY TW TJ TH TL TR TM AE UZ VN YE",
  ],
  [
    "europe",
    "Europe",
    "AL AD AT BY BE BA BG HR CZ DK EE FI FR DE GR HU IS IE IT XK LV LI LT LU MT MD MC ME NL MK NO PL PT RO RU SM RS SK SI ES SE CH UA GB VA",
  ],
  [
    "north-america",
    "North America",
    "AG BS BB BZ CA CR CU DM DO SV GD GT HT HN JM MX NI PA PR KN LC VC TT US",
  ],
  ["south-america", "South America", "AR BO BR CL CO EC GY PY PE SR UY VE"],
  ["oceania", "Oceania", "AU FJ KI MH FM NR NZ PW PG WS SB TO TV VU"],
];

const regionNames = new Intl.DisplayNames(["en"], { type: "region" });

export function countryName(code: string): string {
  return regionNames.of(code) ?? code;
}

export type Continent = { id: string; name: string; codes: string[] };
export type Country = { code: string; name: string; continent: string };

const REAL_CONTINENTS: Continent[] = GROUPS.map(([id, name, codes]) => ({
  id,
  name,
  codes: codes.split(" "),
}));

/** Continents plus "Worldwide", which stands for every country. */
export const CONTINENTS: Continent[] = [
  ...REAL_CONTINENTS,
  { id: "world", name: "Worldwide", codes: REAL_CONTINENTS.flatMap((c) => c.codes) },
];

export const COUNTRIES: Country[] = REAL_CONTINENTS.flatMap((c) =>
  c.codes.map((code) => ({ code, name: countryName(code), continent: c.name })),
).sort((a, b) => a.name.localeCompare(b.name));

const COUNTRY_CODES = new Set(COUNTRIES.map((c) => c.code));
const CONTINENT_BY_ID = new Map(CONTINENTS.map((c) => [c.id, c]));

/** A place is a continent id ("africa") or a two-letter country code ("KE"). */
export function expandPlaces(places: string[]): string[] {
  const out = new Set<string>();
  for (const place of places) {
    const continent = CONTINENT_BY_ID.get(place);
    if (continent) continent.codes.forEach((code) => out.add(code));
    else if (COUNTRY_CODES.has(place)) out.add(place);
  }
  return [...out];
}

export function placeName(place: string): string {
  return CONTINENT_BY_ID.get(place)?.name ?? countryName(place);
}

export function placeLabel(places: string[]): string {
  const names = places.map(placeName);
  return names.length <= 4
    ? names.join(", ")
    : `${names.slice(0, 3).join(", ")} +${names.length - 3} more`;
}
