# Catalog interface

The facilitator serves this static, dependency-free interface:

- `/` searches and filters the live Bazaar catalog.
- `/status` reads facilitator health, settlement channel balances, catalog
  count, and the committed evaluation history.

The files remain directly openable with `file://`; in that mode the shell,
themes, navigation, and accessible offline states work without pretending live
API data is available. No fonts, scripts, or images are loaded from a CDN.

`STYLE.md` and the three scaffold stylesheets are the binding `data-dense`
pack. Product-specific rules live in `app.css`, use tokens exclusively, and
are checked with:

```sh
node scripts/ui-contract-check.mjs
```

`eval/run.ts` appends measured lexical runs to `metrics-history.json`. Rerank
runs are intentionally excluded until they complete successfully with a real
OpenRouter key.
