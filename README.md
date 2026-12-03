# agent-limited

An AI agent that runs in the browser, with nothing to install.

## Run it

Node 22 or later, no packages.

```bash
node scripts/fetch-vendor.mjs   # the browser libraries listed in vendor.json
node server/serve.mjs           # http://127.0.0.1:8080
```

Optional: `.env` (see `.env.example`) and `models.json` (see `models.example.json`).

## Licence

MIT (see `LICENSE`). The libraries in `vendor.json` have their own licences; digpdf is not open source
(see its LICENSE).
