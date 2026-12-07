# Roadmap

- [x] Extractor: search by keyword + country (all countries) or continent, never returning Gmail/Outlook addresses
- [x] Email verifier page
- [ ] Extraction keeps running after the site is closed; results wait on return (no sign-up) — built, still to confirm on the published site
- [x] Check both tools in the running app
- [x] Verify emails automatically during extraction; emails stay on the page; completed run removed after CSV download
- [x] Search through the owner's own Firecrawl connection
- [x] One box for all extracted emails; extracted emails join the verifier list automatically; verifier limit 100,000
- [x] Sender: import a CSV file into the recipient list
- [x] Sender replacements: [[-Email-]], [[-Domain-]], [[-Email-URL-]] (value set on the Sender)
- [x] Free DuckDuckGo website search (no key) first, own Firecrawl connection as fallback — DuckDuckGo refused every test request from the server so far
- [ ] Sender and SMTP connection audit: fix reply handling/timeouts, validation, saved drafts, stopping and reports; test the sending flow
