import { useEffect, useRef, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { PlacePicker } from "@/components/place-picker";
import { EmailBox } from "@/components/email-box";
import { ContactListFilter } from "@/components/contact-list-filter";
import { Button } from "@/components/ui/button";
import { useOwnerKey } from "@/hooks/use-owner-key";
import { advanceExtractions, getExtractions, startExtraction } from "@/lib/jobs.functions";

const TITLE = "Email Shop — Find business emails by keyword and country";
const DESCRIPTION =
  "Search any keyword in any country or continent and collect business email addresses. Gmail and Outlook addresses are never included. No sign-up.";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: TITLE },
      { name: "description", content: DESCRIPTION },
      { property: "og:title", content: TITLE },
      { property: "og:description", content: DESCRIPTION },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: Index,
});

const PER_COUNTRY = [10, 25, 50, 100] as const;

function Index() {
  const ownerKey = useOwnerKey();
  const queryClient = useQueryClient();
  const fetchRuns = useServerFn(getExtractions);
  const start = useServerFn(startExtraction);
  const advance = useServerFn(advanceExtractions);
  const advanceRef = useRef(advance);
  advanceRef.current = advance;

  const [keyword, setKeyword] = useState("");
  const [places, setPlaces] = useState<string[]>([]);
  const [perCountry, setPerCountry] = useState<(typeof PER_COUNTRY)[number]>(100);
  const [autoVerify, setAutoVerify] = useState(true);

  // Runs belong to this browser's private key, which only exists after the page loads.
  const runs = useQuery({
    queryKey: ["runs", ownerKey],
    queryFn: () => fetchRuns({ data: { ownerKey: ownerKey ?? "" } }),
    enabled: ownerKey !== null,
    refetchInterval: (query) =>
      query.state.data?.some((r) => r.status === "running") ? 4000 : false,
  });
  const anyRunning = runs.data?.some((r) => r.status === "running") ?? false;

  // While the page is open, push the runs along faster than the background task does alone.
  useEffect(() => {
    if (!ownerKey || !anyRunning) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        await advanceRef.current({ data: { ownerKey } });
      } catch {
        // the background task still covers it
      }
      if (!cancelled) timer = setTimeout(tick, 1500);
    };
    void tick();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [ownerKey, anyRunning]);

  const startRun = useMutation({
    mutationFn: () =>
      start({
        data: {
          ownerKey: ownerKey ?? "",
          keyword: keyword.trim(),
          places,
          perCountry,
          autoVerify,
        },
      }),
    onSuccess: (result) => {
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      toast.success("Search started. It keeps going even if you close this page.");
      setKeyword("");
      void queryClient.invalidateQueries({ queryKey: ["runs"] });
    },
    onError: () => toast.error("Couldn't start the run. Please try again."),
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!ownerKey) {
      toast.error("Initializing session. Please try again in a moment.");
      return;
    }
    if (keyword.trim().length < 2) {
      toast.error("Please enter a keyword with at least 2 characters.");
      return;
    }
    if (places.length === 0) {
      toast.error("Please select at least one country or continent from the list.");
      return;
    }
    if (!startRun.isPending) {
      startRun.mutate();
    }
  };

  const isFormValid = ownerKey !== null && keyword.trim().length >= 2 && places.length > 0;

  return (
    <main className="mx-auto max-w-5xl px-4 py-10">
      <section className="max-w-3xl">
        <p className="font-mono text-xs font-semibold uppercase tracking-widest text-brand">Email extractor</p>
        <h1 className="mt-2 font-display text-4xl leading-[1.05] font-extrabold tracking-tight sm:text-6xl">
          Business emails, by keyword and country.
        </h1>
        <p className="mt-4 text-lg text-muted-foreground">
          Type what you're looking for, pick where, and Email Shop reads the websites it finds.
          Gmail and Outlook addresses are never included. No sign-up.
        </p>
      </section>

      <form
        className="mt-8 border-2 border-foreground bg-card p-4 shadow-hard sm:p-6"
        onSubmit={handleSubmit}
      >
        <div className="grid gap-5 md:grid-cols-2">
          <div>
            <label htmlFor="keyword" className="mb-1.5 block text-sm font-semibold">
              Keyword
            </label>
            <input
              id="keyword"
              value={keyword}
              maxLength={80}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="e.g. dental clinic, law firm, coffee roaster"
              className="h-11 w-full border-2 border-foreground bg-card px-3 text-sm outline-hidden placeholder:text-muted-foreground focus-visible:ring-3 focus-visible:ring-ring"
            />
          </div>
          <div>
            <label htmlFor="place-input" className="mb-1.5 block text-sm font-semibold">
              Country or continent
            </label>
            <PlacePicker value={places} onChange={setPlaces} />
          </div>
        </div>

        <div className="mt-5 flex flex-wrap items-end justify-between gap-4">
          <fieldset>
            <legend className="mb-1.5 text-sm font-semibold">Websites to read per country</legend>
            <div className="flex gap-2">
              {PER_COUNTRY.map((n) => (
                <button
                  key={n}
                  type="button"
                  aria-pressed={perCountry === n}
                  onClick={() => setPerCountry(n)}
                  className={`h-9 min-w-12 px-2 border-2 border-foreground font-mono text-sm font-semibold ${
                    perCountry === n ? "bg-foreground text-background" : "bg-card hover:bg-secondary"
                  }`}
                >
                  {n}
                </button>
              ))}
            </div>
          </fieldset>
          <label className="flex min-h-9 cursor-pointer items-center gap-2 text-sm font-semibold">
            <input
              type="checkbox"
              checked={autoVerify}
              onChange={(e) => setAutoVerify(e.target.checked)}
              className="size-5 shrink-0 accent-foreground"
            />
            Automatically verify emails as they are found
          </label>
          <Button
            type="submit"
            size="lg"
            disabled={startRun.isPending}
            className={`border-2 border-foreground bg-brand text-brand-foreground shadow-hard-sm hover:bg-brand/90 ${
              !isFormValid ? "opacity-75" : ""
            }`}
          >
            {startRun.isPending ? "Starting…" : "Start extracting"}
          </Button>
        </div>
      </form>

      <ContactListFilter />

      <section className="mt-12" aria-labelledby="runs-heading">
        <h2 id="runs-heading" className="font-display text-2xl font-bold">
          Extracted emails
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Every search adds to this one box. Saved on this device — close the page whenever you like.
        </p>
        {runs.isError ? (
          <p className="mt-4 text-sm text-destructive">Couldn't load your emails. Refresh to try again.</p>
        ) : !runs.data ? (
          <p className="mt-4 text-sm text-muted-foreground">Loading your emails…</p>
        ) : runs.data.length === 0 ? (
          <p className="mt-4 border-2 border-dashed border-border p-6 text-sm text-muted-foreground">
            Nothing here yet. Start a search above and its emails will show up here.
          </p>
        ) : (
          <EmailBox runs={runs.data} ownerKey={ownerKey ?? ""} />
        )}
      </section>
    </main>
  );
}
